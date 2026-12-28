package main

import (
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestNetworkSnapshot(t *testing.T) {
	const site = "https://cloudssh.test"
	lan := net.Interface{Index: 1, Name: "lan", MTU: 1500, Flags: net.FlagUp | net.FlagRunning}
	vpn := net.Interface{Index: 2, Name: "tun", MTU: 1400, Flags: net.FlagUp | net.FlagPointToPoint}
	interfaces := []net.Interface{lan, vpn}
	addresses := []net.Addr{
		&net.IPNet{IP: net.IPv4(192, 0, 2, 1), Mask: net.CIDRMask(24, 32)},
		&net.IPNet{IP: net.ParseIP("2001:db8::1"), Mask: net.CIDRMask(64, 128)},
	}
	addrs := func(i *net.Interface) ([]net.Addr, error) {
		switch i.Index {
		case lan.Index:
			return addresses, nil
		case vpn.Index:
			return nil, nil // An active tunnel may not have an address yet.
		}
		return nil, errors.New("unavailable adapter")
	}
	routes := []string{"r default 1", "r split 2"}
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	b.network = func() []string { return append(interfaceRecords(interfaces, addrs), routes...) }
	initial := b.networkToken(site)
	if initial == "" {
		t.Fatal("missing snapshot")
	}
	slices.Reverse(interfaces)
	slices.Reverse(addresses)
	slices.Reverse(routes)
	interfaces = append(interfaces, net.Interface{Flags: net.FlagLoopback | net.FlagUp}, net.Interface{})
	interfaces[1].HardwareAddr = net.HardwareAddr{1, 2, 3, 4, 5, 6}
	if b.networkToken(site) != initial {
		t.Fatal("ordering, loopback, down or hardware address affected snapshot")
	}
	changed := func() {
		t.Helper()
		if got := b.networkToken(site); got == "" || got == initial {
			t.Fatal("missed network change")
		}
	}
	interfaces[0].Flags &^= net.FlagUp
	changed()
	interfaces[0] = vpn
	interfaces[1].MTU--
	changed()
	interfaces[1] = lan
	addresses[0].(*net.IPNet).IP = net.ParseIP("2001:db8::2")
	changed()
	addresses[0].(*net.IPNet).IP = net.ParseIP("2001:db8::1")
	routes[0] = "r split 1"
	changed()
	routes = nil
	changed() // Route enumeration failed; interfaces still provide a signal.
	interfaces[1].Index = 3
	if b.networkToken(site) != "" || interfaceRecords(make([]net.Interface, 129), addrs) != nil {
		t.Fatal("partial or oversized interface snapshot")
	}
}

func TestNetworkTimeoutOmitsMarker(t *testing.T) {
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	blocked := make(chan struct{})
	defer close(blocked)
	b.network = func() []string {
		<-blocked
		return []string{"late"}
	}
	if b.networkToken("https://cloudssh.test") != "" {
		t.Fatal("slow snapshot should not be used")
	}
}

func TestNetworkHeaderRequiresFreshSitePermit(t *testing.T) {
	const first, second = "https://cloudssh.test", "https://cloudssh.test:8443"
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	calls := 0
	b.network = func() []string {
		calls++
		return []string{"i 1", "a 1"}
	}
	probe := func(method, site, extra string, status int) http.Header {
		t.Helper()
		r := httptest.NewRequest(method, "/", nil)
		r.Host = address
		r.Header.Set("Origin", site)
		if method == "OPTIONS" {
			r.Header.Set("Access-Control-Request-Method", "HEAD")
		}
		if extra != "" {
			r.Header.Add(extra, "test")
		}
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		h := w.Header()
		token := h.Get("X-CloudSSH-Network")
		if w.Code != status || w.Body.Len() != 0 || (token != "") != strings.Contains(h.Get("Access-Control-Expose-Headers"), "X-CloudSSH-Network") {
			t.Fatal("invalid network probe response")
		}
		return h
	}
	approveSite(t, b, first)
	for _, h := range []http.Header{
		probe("HEAD", second, "", 204), probe("HEAD", "http://localhost:8000", "", 204),
		probe("OPTIONS", first, "", 204), probe("HEAD", first, "Origin", 403),
		probe("HEAD", first, "Cookie", 204), probe("HEAD", first, "Authorization", 204),
	} {
		if h.Get("X-CloudSSH-Network") != "" || calls != 0 {
			t.Fatal("network inspected outside a trusted credentialless HEAD")
		}
	}
	approveSite(t, b, second)
	a := probe("HEAD", first, "", 204)
	z := probe("HEAD", first, "", 204)
	other := probe("HEAD", second, "", 204)
	token := a.Get("X-CloudSSH-Network")
	if len(token) != 43 || routeBytes(base64.RawURLEncoding, token, 32) == nil || calls != 3 ||
		token != z.Get("X-CloudSSH-Network") || token == other.Get("X-CloudSSH-Network") || other.Get("X-CloudSSH-Network") == "" ||
		a.Get("X-CloudSSH-Route-Permit") == z.Get("X-CloudSSH-Route-Permit") {
		t.Fatal("network marker must be stable, origin-isolated and independent of the fresh permit")
	}
	b.network = func() []string { return nil }
	failed := probe("HEAD", first, "", 204)
	if failed.Get("X-CloudSSH-Network") != "" || failed.Get("X-CloudSSH-Route-Permit") == "" || !strings.Contains(failed.Get("X-CloudSSH-Features"), "smart-route-v3") {
		t.Fatal("network failure affected the existing protocol")
	}
	b.network = func() []string {
		if _, ok := b.trust.action([]byte(`{"action":"revoke","site":"` + first + `"}`)); !ok {
			t.Error("could not revoke trust during snapshot")
		}
		return []string{"i 1"}
	}
	if probe("HEAD", first, "", 204).Get("X-CloudSSH-Network") != "" {
		t.Fatal("network marker sent after in-flight revocation")
	}
	b.network = func() []string { calls++; return []string{"i 1"} }
	probe("HEAD", first, "", 204)
	for i := 0; len(b.trust.permits) < maxSiteTokens; i++ {
		b.trust.permits[strconv.Itoa(i)] = siteToken{site: second, until: time.Now().Add(time.Minute)}
	}
	if h := probe("HEAD", second, "", 204); calls != 3 || h.Get("X-CloudSSH-Route-Permit") != "" || h.Get("X-CloudSSH-Network") != "" {
		t.Fatal("revocation or exhausted permit budget exposed a network marker")
	}
}
