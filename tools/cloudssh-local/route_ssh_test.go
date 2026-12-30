package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestPublicRouteTargets(t *testing.T) {
	for _, host := range []string{
		"0.1.1.1", "127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1",
		"192.0.0.1", "192.0.2.1", "192.88.99.1", "198.19.0.1", "198.51.100.1", "203.0.113.1", "224.1.1.1", "240.0.0.1",
		"::", "::1", "::ffff:8.8.8.8", "64:ff9b::808:808", "fe80::1", "fd00::1", "ff02::1", "2001::1", "2001:db8::1", "2002::1", "3ffe::1", "3fff::1", "2606:4700::5efe:808:808", "2606:4700::1%eth0",
		"127.1", "0177.0.0.1", "0x7f.0x1", "localhost", "foo.local", "a.internal", "foo.test", "bad..com", "-a.com", "a.com.", "host:22", "https://host.com", "root@host.com", "a.Kom",
	} {
		if validRouteHost(host) {
			t.Error("blocked host accepted", host)
		}
	}
	for _, host := range []string{"8.8.8.8", "2606:4700:4700::1111", "server.example.com"} {
		if !validRouteHost(host) {
			t.Error("public host rejected", host)
		}
	}
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	for _, answer := range []string{"::1", "192.168.1.1", "::ffff:8.8.8.8", "2002::1"} {
		b.lookup = func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr(answer)}, nil
		}
		if addr, fail := b.routeTarget(context.Background(), "server.example.com", 22); addr != "" || fail != "target" {
			t.Fatal("mixed DNS accepted", answer)
		}
	}
}

func TestRouteMeasureLimits(t *testing.T) {
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	now := time.Now()
	if !b.allowMeasure("ssh.example.com", 22, now) || b.allowMeasure("other.example.com", 22, now) || b.allowMeasure("SSH.example.com", 22, now.Add(29*time.Second)) {
		t.Fatal("measurement cooldown")
	}
	for i := 1; i < 10; i++ {
		if !b.allowMeasure("ssh.example.com", 22+i, now.Add(time.Duration(i)*time.Second)) {
			t.Fatal("budget rejected", i)
		}
	}
	if b.allowMeasure("ssh.example.com", 22, now.Add(31*time.Second)) || !b.allowMeasure("ssh.example.com", 22, now.Add(time.Minute)) {
		t.Fatal("minute budget")
	}
}

func TestRouteSSH(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	b := newBridge(t.TempDir(), cancel)
	defer b.revoke()
	key, lanKey := device(t)
	var lookups atomic.Int32
	var blockDNS atomic.Bool
	resolving, resolved := make(chan struct{}), make(chan struct{})
	peers := make(chan net.Conn, 2)
	b.lookup = func(_ context.Context, network, host string) ([]netip.Addr, error) {
		lookups.Add(1)
		if blockDNS.Swap(false) {
			close(resolving)
			select {
			case <-resolved:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if network != "ip" || host != "ssh.example.com." {
			t.Error("unexpected lookup", network, host)
		}
		return []netip.Addr{netip.MustParseAddr("2606:4700:4700::1111"), netip.MustParseAddr("8.8.8.8")}, nil
	}
	b.dial = func(_ context.Context, network, addr string) (net.Conn, error) {
		if network != "tcp" || addr != "[2606:4700:4700::1111]:22" {
			t.Error("dialed unverified address", addr)
		}
		peer, conn := net.Pipe()
		peer.SetDeadline(time.Now().Add(2 * time.Second))
		peers <- peer
		return conn, nil
	}
	ts := httptest.NewServer(b)
	defer ts.Close()
	dial := func(path, source string) (*websocket.Conn, error) {
		ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http")+path, &websocket.DialOptions{Host: address, HTTPHeader: http.Header{"Origin": {source}}})
		return ws, err
	}
	for _, tc := range [][2]string{{"/route-ssh", "https://cloudssh.test"}, {"/route-ssh?host=8.8.8.8", origin}} {
		if c, err := dial(tc[0], tc[1]); err == nil {
			c.CloseNow()
			t.Fatal("unsafe upgrade", tc)
		}
	}
	for i := 0; i < cap(b.slots); i++ {
		b.slots <- struct{}{}
	}
	if c, err := dial("/route-ssh", origin); err == nil {
		c.CloseNow()
		t.Fatal("shared slots bypassed")
	}
	for i := 0; i < cap(b.slots); i++ {
		<-b.slots
	}
	const site = "https://cloudssh.test"
	request := func(purpose, permit string, changes map[string]any) *websocket.Conn {
		t.Helper()
		c, err := dial("/route-ssh", origin)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.CloseNow() })
		kind, nonce, err := c.Read(ctx)
		if err != nil || kind != websocket.MessageText || len(nonce) != 43 || b.authorize(string(nonce)+"\n"+lanKey) {
			t.Fatal("missing independent challenge", err)
		}
		fields := map[string]any{"purpose": purpose, "nonce": string(nonce)}
		for k, v := range changes {
			fields[k] = v
		}
		data := signedRoute(t, key, fields)
		if permit != "" {
			data, _ = json.Marshal(map[string]any{"ticket": json.RawMessage(data), "permit": permit})
		}
		if err := c.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
		return c
	}
	denied := func(c *websocket.Conn) {
		t.Helper()
		_, _, err := c.Read(ctx)
		var ce websocket.CloseError
		if !errors.As(err, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "denied" || len(peers) != 0 {
			t.Fatal("unauthorized request admitted", err)
		}
	}
	denied(request("dial", secret(), nil))
	denied(request("measure", secret(), nil))
	approveSite(t, b, site)
	approveSite(t, b, "https://other.test")
	fresh := func() string {
		_, permit := probeSite(t, b, site)
		if permit == "" {
			t.Fatal("missing permit")
		}
		return permit
	}
	denied(request("enroll", fresh(), nil))
	denied(request("dial", fresh(), map[string]any{"nonce": secret()}))
	stale := fresh()
	sitePOST(t, b, `{"action":"revoke","site":"`+site+`"}`, 204)
	approveSite(t, b, site)
	for _, purpose := range []string{"dial", "measure"} {
		denied(request(purpose, "", nil)) // bare v2 ticket
		denied(request(purpose, secret(), nil))
		denied(request(purpose, stale, nil))
		denied(request(purpose, fresh(), map[string]any{"site": "https://untrusted.test"}))
		denied(request(purpose, fresh(), map[string]any{"site": "https://other.test"}))
	}
	if lookups.Load() != 0 {
		t.Fatal("unauthorized ticket caused DNS lookup")
	}
	blockDNS.Store(true)
	inFlight := fresh()
	pending := request("dial", inFlight, nil)
	select {
	case <-resolving:
	case <-ctx.Done():
		t.Fatal("DNS not started")
	}
	denied(request("dial", inFlight, nil))
	sitePOST(t, b, `{"action":"revoke","site":"`+site+`"}`, 204)
	approveSite(t, b, site)
	close(resolved)
	denied(pending)
	if lookups.Load() != 1 {
		t.Fatal("reused in-flight permit")
	}
	used := fresh()
	c := request("measure", used, nil)
	var peer net.Conn
	select {
	case peer = <-peers:
	case <-ctx.Done():
		t.Fatal("no measure connection")
	}
	defer peer.Close()
	if err := c.Write(ctx, websocket.MessageBinary, []byte(clientHello)); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(peer, "notice\nSSH-2.0-private_server\r\n"); err != nil {
		t.Fatal(err)
	}
	kind, data, err := c.Read(ctx)
	var timing map[string]float64
	if err != nil || kind != websocket.MessageText || json.Unmarshal(data, &timing) != nil || len(timing) != 2 || timing["tcpMs"] <= 0 || timing["bannerMs"] < timing["tcpMs"] {
		t.Fatal("wrong measurement", err)
	}
	if n, err := peer.Read(make([]byte, 1)); n != 0 || err != io.EOF {
		t.Fatal("measurement sent bytes or did not close", err)
	}
	if _, _, err := c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatal("measurement not closed", err)
	}
	rateLimited := fresh()
	denied(request("measure", rateLimited, nil))
	b.trust.mu.Lock()
	_, stranded := b.trust.permits[rateLimited]
	b.trust.mu.Unlock()
	if stranded {
		t.Fatal("rate-limited measurement stranded claimed permit")
	}
	denied(request("dial", used, nil))
	if lookups.Load() != 2 {
		t.Fatal("replayed measurement permit")
	}
	c = request("dial", fresh(), map[string]any{"serverId": 2, "username": "admin"})
	if kind, data, err := c.Read(ctx); err != nil || kind != websocket.MessageText || string(data) != "open" {
		t.Fatal("missing open", err)
	}
	peer = <-peers
	defer peer.Close()
	if err := c.Write(ctx, websocket.MessageBinary, []byte(clientHello)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, len(clientHello))
	if _, err = io.ReadFull(peer, buf); err != nil || string(buf) != clientHello {
		t.Fatal("wrong SSH identification", err)
	}
	if _, err = io.WriteString(peer, "SSH-1.5-bad\n"); err != nil {
		t.Fatal(err)
	}
	if _, _, err = c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatal("banner guard bypassed", err)
	}
}

func TestMeasureRouteRejectsInvalidIdentification(t *testing.T) {
	for _, banner := range []string{"SSH-2.0-\r\n", "HTTP/1.0 200 OK\r\n", ""} {
		peer, conn := net.Pipe()
		if banner != "" {
			go func() { defer peer.Close(); io.WriteString(peer, banner) }()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		data, fail := measureRoute(ctx, conn, time.Now())
		cancel()
		peer.Close()
		if data != nil || (banner != "" && fail != "target") || (banner == "" && fail != "timeout") {
			t.Fatal("incorrect measurement failure", fail)
		}
	}
}
