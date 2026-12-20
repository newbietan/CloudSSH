package main

import (
	"context"
	"net"
	"net/http"
	"os"
	"strconv"
	"testing"
	"time"
)

// Only compiled into the test executable. The production destination policy
// still runs; no user-specified IP can ever be dialed from this fixture.
func TestBrowserFixture(t *testing.T) {
	code := os.Getenv("CLOUDSSH_LOCAL_TEST_PAIR")
	if code == "" {
		t.Skip("started by tests/local-ssh.mjs")
	}
	port, err := strconv.ParseUint(os.Getenv("CLOUDSSH_LOCAL_TEST_PORT"), 10, 16)
	if err != nil || port < 1024 {
		t.Fatal("invalid fixture port")
	}
	b := newBridge(t.TempDir(), func() {})
	defer b.revoke()
	if err := save(b.dir, "site", []byte("https://cloudssh.test")); err != nil {
		t.Fatal(err)
	}
	if err := save(b.dir, "pair", digest(code)); err != nil {
		t.Fatal(err)
	}
	b.dial = func(ctx context.Context, network, target string) (net.Conn, error) {
		if network != "tcp" || target != "192.168.1.77:22" {
			t.Errorf("unexpected target")
			return nil, net.ErrClosed
		}
		return (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp4", "127.0.0.1:"+strconv.Itoa(int(port)))
	}
	l, err := net.Listen("tcp4", address)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	t.Log("fixture-listening")
	srv := &http.Server{Handler: b, ReadHeaderTimeout: time.Second * 5}
	if err := srv.Serve(l); err != nil {
		t.Fatal(err)
	}
}
