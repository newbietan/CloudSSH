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
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

const address = "127.0.0.1:37629"
const origin = "http://" + address

//go:embed web
var assets embed.FS

type bridge struct {
	dir      string
	mu       sync.Mutex
	sessions context.Context
	pending  map[string]*ecdsa.PublicKey
	frames   map[string]time.Time
	trust    *siteTrust
	network  func() []string
	revoke   context.CancelFunc
	stop     context.CancelFunc
	slots    chan struct{}
	dial     func(context.Context, string, string) (net.Conn, error)
	lookup   func(context.Context, string, string) ([]netip.Addr, error)
	measures []routeMeasure
}

func newBridge(dir string, stop context.CancelFunc) *bridge {
	ctx, cancel := context.WithCancel(context.Background())
	return &bridge{dir: dir, trust: newSiteTrust(dir), network: currentNetwork, stop: stop, sessions: ctx, revoke: cancel,
		pending: make(map[string]*ecdsa.PublicKey), frames: make(map[string]time.Time),
		lookup: (&net.Resolver{PreferGo: true, StrictErrors: true}).LookupNetIP,
		slots:  make(chan struct{}, 8), dial: (&net.Dialer{Timeout: 10 * time.Second}).DialContext}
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

func verify(pub *ecdsa.PublicKey, nonce, host string, port int, proof string) bool {
	sig, err := base64.RawURLEncoding.DecodeString(proof)
	if pub == nil || err != nil || len(sig) != 64 {
		return false
	}
	hash := digest("cloudssh-local-v1\n" + nonce + "\n" + host + "\n" + strconv.Itoa(port))
	return ecdsa.Verify(pub, hash, new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
}

// A fresh key is admitted only by a same-origin POST from the loopback UI, for
// one pending WS challenge. No long-lived identity or deployment is registered.
func (b *bridge) authorize(input string) bool {
	nonce, encoded, ok := strings.Cut(input, "\n")
	if !ok || len(nonce) != 43 {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if existing, pending := b.pending[nonce]; !pending || existing != nil {
		return false
	}
	pub := parseKey(encoded)
	if pub == nil {
		return false
	}
	b.pending[nonce] = pub
	return true
}

func (b *bridge) takeKey(nonce string) *ecdsa.PublicKey {
	b.mu.Lock()
	defer b.mu.Unlock()
	key := b.pending[nonce]
	delete(b.pending, nonce)
	return key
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
	socket := r.URL.Path == "/ssh" || r.URL.Path == "/route-ssh"
	if r.Method == http.MethodGet && !socket {
		if r.URL.Path == "/site-trust" {
			if !fetchHeader(r, "Sec-Fetch-Dest", "document") {
				deny()
				return
			}
			serveAsset(w, "/")
			return
		}
		b.frameHeaders(h, r)
		if frameOnly(r.URL.Path) && h.Get("X-Frame-Options") == "DENY" {
			deny()
			return
		}
		if r.URL.Path == "/saved" {
			// The read-only inventory cannot start an engine or open a connection.
			h.Add("Content-Security-Policy", "connect-src 'none'; worker-src 'none'")
		}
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
	if r.URL.Path == "/site-trust" && r.Method == http.MethodPost {
		b.trust.post(w, r)
		return
	}
	if socket && r.Method == http.MethodGet {
		select {
		case b.slots <- struct{}{}:
			defer func() { <-b.slots }()
		default:
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if r.URL.Path == "/route-ssh" {
			b.routeSSH(w, r)
		} else {
			b.connect(w, r)
		}
		return
	}
	if r.URL.Path != "/authorize" || r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/octet-stream" {
		deny()
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256))
	if err != nil || !b.authorize(string(body)) {
		deny()
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func serveAsset(w http.ResponseWriter, path string) {
	var mime string
	switch {
	case path == "/route":
		mime = "text/html; charset=utf-8"
		if data, err := assets.ReadFile("web/dist/route.html.gz"); err == nil {
			w.Header().Set("Content-Type", mime)
			w.Header().Set("Content-Encoding", "gzip")
			w.Write(data)
			return
		}
		path = "/index.html"
	case path == "/" || frameOnly(path):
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

// Only return fixed codes to the browser, never the target or the OS error string.
func dialFailure(err error) string {
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
		return "timeout"
	}
	var code syscall.Errno
	if errors.As(err, &code) {
		// Windows sockets report Winsock codes rather than Go's synthetic POSIX errno values.
		switch {
		case code == syscall.ETIMEDOUT || (runtime.GOOS == "windows" && code == 10060):
			return "timeout"
		case code == syscall.ECONNREFUSED || (runtime.GOOS == "windows" && code == 10061):
			return "refused"
		case code == syscall.EHOSTUNREACH || code == syscall.ENETUNREACH ||
			(runtime.GOOS == "windows" && (code == 10065 || code == 10051)):
			return "unreachable"
		}
	}
	return "dial"
}

// Only the local UI can authorize a specific LAN SSH endpoint. The first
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
	b.mu.Lock()
	b.pending[nonce] = nil
	b.mu.Unlock()
	defer b.takeKey(nonce)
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
	ctx, done := context.WithCancel(b.sessions)
	defer done()
	if !verify(b.takeKey(nonce), nonce, req.Host, req.Port, req.Proof) {
		ws.Close(websocket.StatusPolicyViolation, "denied")
		return
	}
	target, ok := destination(req.Host, req.Port)
	if !ok {
		ws.Close(websocket.StatusPolicyViolation, "target")
		return
	}
	conn, err := b.dial(ctx, "tcp", target)
	if err != nil {
		ws.Close(websocket.StatusTryAgainLater, dialFailure(err))
		return
	}
	defer conn.Close()
	openRelay(ctx, ws, conn)
}

func openRelay(ctx context.Context, ws *websocket.Conn, conn net.Conn) {
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	ws.SetReadLimit(32 * 1024)
	if ws.Write(ctx, websocket.MessageText, []byte("open")) != nil {
		return
	}
	relay(ctx, ws, conn)
}

// http.Server closes the listener before Serve returns. Retire our control
// files while we still own the port, never after a successor can bind it.
type serviceListener struct {
	net.Listener
	dir  string
	once sync.Once
}

func (l *serviceListener) Close() error {
	l.once.Do(func() {
		os.Remove(filepath.Join(l.dir, "running"))
		os.Remove(filepath.Join(l.dir, "control"))
	})
	return l.Listener.Close()
}

func serve(dir string) error {
	if _, err := assets.Open("web/dist/index.html.gz"); err != nil {
		return errors.New("missing local UI: build with node scripts/build-local.mjs")
	}
	raw, err := net.Listen("tcp4", address)
	if err != nil {
		return err
	}
	listener := &serviceListener{Listener: raw, dir: dir}
	defer listener.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	key := secret()
	if err := save(dir, "running", []byte(key)); err != nil {
		return err
	}
	if err := save(dir, "control", digest(key)); err != nil {
		return err
	}
	handler := newBridge(dir, stop)
	server := http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, WriteTimeout: 15 * time.Second, MaxHeaderBytes: 8192}
	go func() { <-ctx.Done(); server.Close() }()
	err = server.Serve(listener)
	handler.revoke()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
