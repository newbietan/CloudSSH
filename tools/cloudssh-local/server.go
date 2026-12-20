package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const address = "127.0.0.1:37629"
const origin = "http://" + address
const pairTTL = 5 * time.Minute

//go:embed web
var assets embed.FS

type bridge struct {
	dir    string
	mu     sync.Mutex
	paired context.Context
	revoke context.CancelFunc
	stop   context.CancelFunc
	slots  chan struct{}
	dial   func(context.Context, string, string) (net.Conn, error)
}

func newBridge(dir string, stop context.CancelFunc) *bridge {
	ctx, cancel := context.WithCancel(context.Background())
	return &bridge{dir: dir, stop: stop, paired: ctx, revoke: cancel,
		slots: make(chan struct{}, 8), dial: (&net.Dialer{Timeout: 10 * time.Second}).DialContext}
}

func secret() string {
	var data [32]byte
	rand.Read(data[:])
	return base64.RawURLEncoding.EncodeToString(data[:])
}

func digest(value string) []byte {
	d := sha256.Sum256([]byte(value))
	return d[:]
}

func matches(dir, file, token string) bool {
	if len(token) != 43 {
		return false
	}
	stored, err := os.ReadFile(filepath.Join(dir, file))
	return err == nil && subtle.ConstantTimeCompare(stored, digest(token)) == 1
}

func parseKey(encoded string) *ecdsa.PublicKey {
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(raw) != 91 {
		return nil
	}
	value, err := x509.ParsePKIXPublicKey(raw)
	pub, ok := value.(*ecdsa.PublicKey)
	if err != nil || !ok || pub.Curve != elliptic.P256() {
		return nil
	}
	return pub
}

func verify(dir, nonce, host string, port int, proof string) bool {
	data, err := os.ReadFile(filepath.Join(dir, "browser"))
	if err != nil {
		return false
	}
	pub := parseKey(string(data))
	sig, err := base64.RawURLEncoding.DecodeString(proof)
	if pub == nil || err != nil || len(sig) != 64 {
		return false
	}
	hash := digest("cloudssh-local-v1\n" + nonce + "\n" + host + "\n" + strconv.Itoa(port))
	return ecdsa.Verify(pub, hash, new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

func (b *bridge) pair(input string) bool {
	code, pub, ok := strings.Cut(input, "\n")
	if !ok || parseKey(pub) == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	path := filepath.Join(b.dir, "pair")
	info, err := os.Stat(path)
	if err != nil || time.Since(info.ModTime()) < 0 || time.Since(info.ModTime()) > pairTTL || !matches(b.dir, "pair", code) {
		return false
	}
	if os.Remove(path) != nil || save(b.dir, "browser", []byte(pub)) != nil {
		return false
	}
	b.revoke()
	b.paired, b.revoke = context.WithCancel(context.Background())
	return true
}

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' ws://"+address+"; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Embedder-Policy", "require-corp")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	// WebKit sends Origin: null on same-origin POST under no-referrer.
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Frame-Options", "DENY")
	deny := func() { w.WriteHeader(http.StatusForbidden) }
	if r.Host != address || r.URL.RawQuery != "" || r.URL.RawPath != "" {
		deny()
		return
	}
	if r.Method == http.MethodHead || r.Method == http.MethodOptions {
		b.probe(w, r)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path != "/ssh" {
		b.frameHeaders(h, r)
		serveAsset(w, r.URL.Path)
		return
	}
	// Do not accept wildcard origins, same-site siblings, DNS aliases, cookies or URL tokens.
	if r.URL.Path == "/status" && r.Method == http.MethodPost && len(r.Header.Values("Origin")) == 0 {
		challenge, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64))
		key, readErr := os.ReadFile(filepath.Join(b.dir, "running"))
		if err != nil || readErr != nil || len(challenge) != 43 {
			deny()
			return
		}
		w.Write(controlProof(key, challenge))
		return
	}
	if r.URL.Path == "/stop" && r.Method == http.MethodPost && len(r.Header.Values("Origin")) == 0 {
		key, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64))
		if err != nil || !matches(b.dir, "control", string(key)) {
			deny()
			return
		}
		w.WriteHeader(http.StatusNoContent)
		b.stop()
		return
	}
	if len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != origin {
		deny()
		return
	}
	if r.URL.Path == "/ssh" && r.Method == http.MethodGet {
		select {
		case b.slots <- struct{}{}:
			defer func() { <-b.slots }()
		default:
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		b.connect(w, r)
		return
	}
	if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/octet-stream" {
		deny()
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256))
	if err != nil {
		deny()
		return
	}
	switch r.URL.Path {
	case "/pair":
		if b.pair(string(body)) {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	case "/check":
		pub, err := os.ReadFile(filepath.Join(b.dir, "browser"))
		if err == nil && len(pub) > 0 && string(pub) == string(body) {
			w.WriteHeader(http.StatusNoContent)
		} else {
			w.WriteHeader(http.StatusOK) // unpaired is the normal first visit
		}
		return
	}
	deny()
}

func serveAsset(w http.ResponseWriter, path string) {
	var mime string
	switch {
	case path == "/":
		path = "/index.html"
		mime = "text/html; charset=utf-8"
	case strings.HasPrefix(path, "/assets/") && strings.HasSuffix(path, ".js"):
		mime = "text/javascript"
	case strings.HasPrefix(path, "/assets/") && strings.HasSuffix(path, ".css"):
		mime = "text/css"
	default:
		w.WriteHeader(http.StatusNotFound)
		return
	}
	data, err := assets.ReadFile("web/dist" + path + ".gz")
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Content-Encoding", "gzip")
	w.Write(data)
}

// Only a paired local browser can request a specific LAN SSH endpoint. The first
// frame is never forwarded. There is no command, file, DNS, proxy or credential API.
func (b *bridge) connect(w http.ResponseWriter, r *http.Request) {
	ws, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(512)
	initial, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	nonce := secret()
	if ws.Write(initial, websocket.MessageText, []byte(nonce)) != nil {
		return
	}
	kind, data, err := ws.Read(initial)
	var req struct {
		Proof, Host string
		Port        int
	}
	if err != nil || kind != websocket.MessageText || json.Unmarshal(data, &req) != nil {
		return
	}
	b.mu.Lock()
	allowed := verify(b.dir, nonce, req.Host, req.Port, req.Proof)
	ctx, done := context.WithCancel(b.paired)
	b.mu.Unlock()
	defer done()
	if !allowed {
		ws.Close(websocket.StatusPolicyViolation, "pair")
		return
	}
	target, ok := destination(req.Host, req.Port)
	if !ok {
		ws.Close(websocket.StatusPolicyViolation, "target")
		return
	}
	conn, err := b.dial(ctx, "tcp", target)
	if err != nil {
		ws.Close(websocket.StatusTryAgainLater, "dial")
		return
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	ws.SetReadLimit(32 * 1024)
	if ws.Write(ctx, websocket.MessageText, []byte("open")) != nil {
		return
	}
	relay(ctx, ws, conn)
}

func serve(dir string) error {
	if _, err := assets.Open("web/dist/index.html.gz"); err != nil {
		return errors.New("missing local UI: build with node scripts/build-local.mjs")
	}
	listener, err := net.Listen("tcp4", address)
	if err != nil {
		return err
	}
	defer listener.Close()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	key := secret()
	if err := save(dir, "running", []byte(key)); err != nil {
		return err
	}
	defer os.Remove(filepath.Join(dir, "running"))
	if err := save(dir, "control", digest(key)); err != nil {
		return err
	}
	defer os.Remove(filepath.Join(dir, "control"))
	handler := newBridge(dir, stop)
	server := http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, WriteTimeout: 15 * time.Second, MaxHeaderBytes: 8192}
	go func() { <-ctx.Done(); server.Close() }()
	err = server.Serve(listener)
	handler.mu.Lock()
	handler.revoke()
	handler.mu.Unlock()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
