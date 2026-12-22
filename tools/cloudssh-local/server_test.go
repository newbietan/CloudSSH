package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func device(t *testing.T) (*ecdsa.PrivateKey, string) {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(k.Public())
	if err != nil {
		t.Fatal(err)
	}
	return k, base64.RawURLEncoding.EncodeToString(der)
}

func TestListenerCleanupDoesNotRemoveSuccessorFiles(t *testing.T) {
	raw, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	l := &serviceListener{Listener: raw, dir: dir}
	write := func(value string) {
		for _, name := range []string{"running", "control"} {
			if err := save(dir, name, []byte(value)); err != nil {
				t.Fatal(err)
			}
		}
	}
	write("old")
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"running", "control"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("%s survived listener shutdown", name)
		}
	}
	write("new")
	l.Close() // deferred after Serve returned
	for _, name := range []string{"running", "control"} {
		if b, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(b) != "new" {
			t.Fatalf("%s removed by previous listener", name)
		}
	}
}

func TestEndpointPolicy(t *testing.T) {
	for _, host := range []string{"10.1.2.3", "192.168.100.2", "172.16.1.1", "172.31.255.254", "fd00:1::ff"} {
		if _, ok := destination(host, 22); !ok {
			t.Error(host)
		}
	}
	for _, host := range []string{"localhost", "127.0.0.1", "::1", "169.254.169.254", "192.168.1.1:22", "192.168.01.1", "172.32.0.1", "172.15.0.1", "8.8.8.8", "::ffff:10.1.2.3", "fd00::1%en0", "fe80::1", "100.64.1.1", "0.0.0.0", "example.test", "::", "ff02::1"} {
		if _, ok := destination(host, 22); ok {
			t.Error(host)
		}
	}
	for _, port := range []int{-1, 0, 65536, 23, 80, 443, 25, 465, 587, 110, 143, 993, 995, 3306, 5432, 6379, 9200, 11211, 27017, 5060} {
		if _, ok := destination("10.0.0.1", port); ok {
			t.Error(port)
		}
	}
}

func TestSingleUseAuthorizationAndHTTPBoundary(t *testing.T) {
	b := newBridge(t.TempDir(), func() { t.Error("untrusted shutdown") })
	defer func() { b.revoke() }()
	post := func(host, source, path, key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", path, strings.NewReader(key))
		r.Host = host
		if source != "" {
			r.Header.Set("Origin", source)
		}
		r.Header.Set("Content-Type", "application/octet-stream")
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		return w
	}
	nonce := secret()
	_, key := device(t)
	body := nonce + "\n" + key
	if post(address, origin, "/authorize", body).Code != 403 {
		t.Fatal("no active challenge")
	}
	b.pending[nonce] = nil
	for _, test := range [][3]string{{"evil.invalid", origin, "/authorize"}, {address, "null", "/authorize"}, {address, "", "/authorize"}, {address, "https://evil.invalid", "/authorize"}, {address, origin, "/authorize?a=1"}, {address, origin, "/stop"}, {address, origin, "/check"}, {address, origin, "/pair"}} {
		w := post(test[0], test[1], test[2], body)
		if w.Code != 403 || w.Header().Get("Access-Control-Allow-Origin") != "" || w.Header().Get("X-Frame-Options") != "DENY" {
			t.Fatal(test, w.Code)
		}
	}
	if post(address, origin, "/authorize", nonce+"\ninvalid").Code != 403 {
		t.Fatal("malformed key")
	}
	if post(address, origin, "/authorize", body).Code != 204 {
		t.Fatal("local authorization failed")
	}
	if post(address, origin, "/authorize", body).Code != 403 {
		t.Fatal("replay")
	}
	if b.takeKey(nonce) == nil || b.takeKey(nonce) != nil {
		t.Fatal("not consumed")
	}
	if post(address, origin, "/authorize", body).Code != 403 {
		t.Fatal("replayed closed challenge")
	}
}

func TestDialFailure(t *testing.T) {
	for _, tt := range []struct {
		err  error
		want string
	}{
		{context.DeadlineExceeded, "timeout"},
		{syscall.ETIMEDOUT, "timeout"},
		{syscall.EHOSTUNREACH, "unreachable"},
		{syscall.ENETUNREACH, "unreachable"},
		{syscall.ECONNREFUSED, "refused"},
		{errors.New("sensitive endpoint: connection refused"), "dial"},
	} {
		err := &net.OpError{Op: "dial", Net: "tcp", Err: tt.err}
		if got := dialFailure(err); got != tt.want {
			t.Errorf("dialFailure(%v): got %q, want %q", err, got, tt.want)
		}
	}
}

func TestBanner(t *testing.T) {
	for _, s := range []string{"HTTP/1.0 200 OK\r\n", "SSH-1.5-bad\n", strings.Repeat("a", 256) + "\nSSH-2.0-OK\n", strings.Repeat("x\n", 32768) + "SSH-2.0-OK\n"} {
		if _, ok := sshBanner(bufio.NewReader(strings.NewReader(s))); ok {
			t.Error("invalid banner accepted")
		}
	}
}

func TestAuthenticatedRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	b := newBridge(t.TempDir(), cancel)
	defer b.revoke()
	signer, key := device(t)

	server, client := net.Pipe()
	defer server.Close()
	b.dial = func(_ context.Context, network, addr string) (net.Conn, error) {
		if network != "tcp" || addr != "10.2.3.4:2222" {
			t.Error("unexpected destination", addr)
		}
		return client, nil
	}
	ts := httptest.NewServer(b)
	defer ts.Close()
	dial := func(source string) (*websocket.Conn, error) {
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+"/ssh", &websocket.DialOptions{Host: address, HTTPHeader: http.Header{"Origin": []string{source}}})
		return c, err
	}
	if c, err := dial("https://evil.invalid"); err == nil {
		c.CloseNow()
		t.Fatal("cross-origin upgrade")
	}
	for _, tc := range [][2]string{{"", "10.2.3.4"}, {secret(), "10.2.3.4"}, {key, "127.0.0.1"}, {key, "10.2.3.4"}} {
		c, err := dial(origin)
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		_, nonce, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if tc[0] != "" && !b.authorize(string(nonce)+"\n"+key) {
			t.Fatal("pending challenge not found")
		}
		hash := digest("cloudssh-local-v1\n" + string(nonce) + "\n" + tc[1] + "\n2222")
		r, s, err := ecdsa.Sign(rand.Reader, signer, hash)
		if err != nil {
			t.Fatal(err)
		}
		proof := base64.RawURLEncoding.EncodeToString(append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...))
		if tc[0] != "" && tc[0] != key {
			proof = secret()
		}
		if verify(&signer.PublicKey, secret(), tc[1], 2222, proof) || verify(&signer.PublicKey, string(nonce), tc[1], 22, proof) {
			t.Fatal("replay or target substitution")
		}
		payload, _ := json.Marshal(map[string]any{"host": tc[1], "proof": proof, "port": 2222})
		if err = c.Write(ctx, websocket.MessageText, payload); err != nil {
			t.Fatal(err)
		}
		_, msg, err := c.Read(ctx)
		if tc[0] != key || tc[1] == "127.0.0.1" {
			if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
				t.Fatal("upgrade not rejected", err)
			}
			continue
		}
		if err != nil || string(msg) != "open" {
			t.Fatal(err)
		}
		if err := c.Write(ctx, websocket.MessageBinary, []byte(clientHello)); err != nil {
			t.Fatal(err)
		}
		server.SetDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, len(clientHello))
		if _, err = io.ReadFull(server, buf); err != nil || string(buf) != clientHello {
			t.Fatal("unexpected bytes", err)
		}
		if _, err = io.WriteString(server, "welcome\nSSH-2.0-test\r\nnext"); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"SSH-2.0-test\r\n", "next"} {
			k, v, err := c.Read(ctx)
			if err != nil || k != websocket.MessageBinary || string(v) != want {
				t.Fatal("wrong data", err)
			}
			if err = c.Write(ctx, websocket.MessageText, []byte("ack")); err != nil {
				t.Fatal(err)
			}
		}
		if err = c.Write(ctx, websocket.MessageBinary, []byte("abc")); err != nil {
			t.Fatal(err)
		}
		if _, err = io.ReadFull(server, buf[:3]); err != nil || string(buf[:3]) != "abc" {
			t.Fatal("wrong data", err)
		}
		// EOF must follow the tail, even if the browser hasn't sent its ACK yet.
		if _, err = io.WriteString(server, "tail"); err != nil {
			t.Fatal(err)
		}
		server.Close()
		if k, v, err := c.Read(ctx); err != nil || k != websocket.MessageBinary || string(v) != "tail" {
			t.Fatal("missing final data", err)
		}
		_, _, err = c.Read(ctx)
		var closeErr websocket.CloseError
		if !errors.As(err, &closeErr) || closeErr.Code != websocket.StatusNormalClosure || closeErr.Reason != "eof" {
			t.Fatal("missing relay EOF", err)
		}
	}
}
