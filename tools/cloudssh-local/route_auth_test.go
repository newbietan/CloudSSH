package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"
)

func signedRoute(t *testing.T, key *ecdsa.PrivateKey, changes map[string]any) []byte {
	t.Helper()
	fields := map[string]any{
		"site": "https://cloudssh.test", "serverId": 1, "host": "ssh.example.com", "port": 22,
		"username": "root", "fingerprint": "SHA256:" + base64.RawStdEncoding.EncodeToString(digest("pin")), "authMethod": "password",
		"purpose": "dial", "nonce": secret(), "expires": time.Now().Add(50 * time.Second).UnixMilli(),
	}
	for k, v := range changes {
		fields[k] = v
	}
	data, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	payload := base64.RawURLEncoding.EncodeToString(data)
	r, s, err := ecdsa.Sign(rand.Reader, key, digest("cloudssh-smart-route-v2."+payload))
	if err != nil {
		t.Fatal(err)
	}
	sig := append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
	ticket, _ := json.Marshal(map[string]string{
		"payload": payload, "signature": base64.RawURLEncoding.EncodeToString(sig),
		"authority": base64.RawURLEncoding.EncodeToString(elliptic.Marshal(key.Curve, key.X, key.Y)),
	})
	return ticket
}

func TestRouteSites(t *testing.T) {
	dir := t.TempDir()
	for _, site := range []string{"", "http://localhost:8787", "http://127.0.0.1", "https://user@host", "https://UPPER.test", "https://*.test", "https://a..test", "https://a.test/", "https://a.test?q", "https://a.test#x", "https://a.test:443", "https://a.test:080", "https://[a.test]:8443", "https://127.1", "https://0x7f000001"} {
		if registerRouteSite(dir, site) == nil {
			t.Errorf("registered noncanonical origin %q", site)
		}
	}
	const first, second = "https://cloudssh.test", "https://other.test:8443"
	for _, site := range []string{first, second, first} {
		if err := registerRouteSite(dir, site); err != nil {
			t.Fatal(err)
		}
	}
	b := newBridge(dir, nil)
	defer b.revoke()
	if !b.trustedRouteSite(first) || !b.trustedRouteSite(second) || b.trustedRouteSite("https://other.test") || b.trustedRouteSite("https://sub.cloudssh.test") {
		t.Fatal("did not persist exact origins")
	}
	file := filepath.Join(dir, routeSitesFile)
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("insecure site file", err)
		}
		if err := os.Chmod(file, 0644); err != nil || b.trustedRouteSite(first) || registerRouteSite(dir, first) == nil {
			t.Fatal("unsafe permissions accepted", err)
		}
	}
	if err := save(dir, routeSitesFile, []byte("corrupt")); err != nil || b.trustedRouteSite(first) || registerRouteSite(dir, first) == nil {
		t.Fatal("corrupt file accepted or overwritten", err)
	}
	ids := make(map[string]bool)
	for i := 0; i < maxRoutes; i++ {
		ids[routeSiteID("https://site"+strconv.Itoa(i)+".test")] = true
	}
	data, _ := json.Marshal(ids)
	if err := save(dir, routeSitesFile, data); err != nil || registerRouteSite(dir, "https://site0.test") != nil || registerRouteSite(dir, first) == nil {
		t.Fatal("site limit not enforced", err)
	}
}

func TestLegacyRouteGrant(t *testing.T) {
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	key, _ := device(t)
	nonce := secret()
	ticket := verifyRoute(signedRoute(t, key, map[string]any{"nonce": nonce}), nonce)
	if ticket == nil {
		t.Fatal("invalid fixture")
	}
	// Write the original v1 format independently of the new authorization check.
	identity, _ := json.Marshal([]any{ticket.Site, ticket.Authority, ticket.ServerID, ticket.Host, ticket.Port, ticket.Fingerprint, ticket.Username, ticket.AuthMethod})
	id := base64.RawURLEncoding.EncodeToString(digest(string(identity)))
	data, _ := json.Marshal(map[string]bool{id: true})
	if err := save(b.dir, legacyRouteFile, data); err != nil {
		t.Fatal(err)
	}
	if !b.canFrameRoute(ticket.Site) || !b.routeAllowed(ticket) || b.trustedRouteSite(ticket.Site) {
		t.Fatal("legacy grant lost or promoted to site-wide trust")
	}
	ticket.Purpose = "measure"
	if !b.routeAllowed(ticket) {
		t.Fatal("legacy measurement denied")
	}
	for field, change := range map[string]func(*routeTicket){
		"site":        func(v *routeTicket) { v.Site = "https://other.test" },
		"authority":   func(v *routeTicket) { v.Authority = secret() },
		"serverId":    func(v *routeTicket) { v.ServerID++ },
		"host":        func(v *routeTicket) { v.Host = "other.example.com" },
		"port":        func(v *routeTicket) { v.Port++ },
		"username":    func(v *routeTicket) { v.Username = "admin" },
		"fingerprint": func(v *routeTicket) { v.Fingerprint = "SHA256:" + secret() },
		"authMethod":  func(v *routeTicket) { v.AuthMethod = "none" },
	} {
		changed := *ticket
		change(&changed)
		if b.routeAllowed(&changed) {
			t.Error("widened legacy grant", field)
		}
	}
	if err := save(b.dir, legacyRouteFile, []byte("corrupt")); err != nil || b.routeAllowed(ticket) || b.canFrameRoute(ticket.Site) {
		t.Fatal("corrupt grant accepted", err)
	}
}

func TestRouteTicketValidation(t *testing.T) {
	key, _ := device(t)
	nonce := secret()
	sign := func(k string, v any) []byte {
		fields := map[string]any{"nonce": nonce}
		fields[k] = v
		return signedRoute(t, key, fields)
	}
	for k, v := range map[string]any{"site": "https://bad..site", "serverId": 1.5, "host": "10.1.1.1", "port": 443, "username": "a\nb", "fingerprint": "SHA256:invalid", "authMethod": "interactive", "purpose": "enroll", "nonce": "bad", "expires": time.Now().Add(2 * time.Minute).UnixMilli(), "unknown": true} {
		if verifyRoute(sign(k, v), nonce) != nil {
			t.Error("accepted invalid field", k)
		}
	}
	if verifyRoute(sign("expires", time.Now().UnixMilli()), nonce) != nil {
		t.Error("expired ticket")
	}
	data := sign("purpose", "dial")
	for _, field := range []string{"payload", "authority", "signature"} {
		var ticket map[string]string
		json.Unmarshal(data, &ticket)
		ticket[field] = secret()
		raw, _ := json.Marshal(ticket)
		if verifyRoute(raw, nonce) != nil {
			t.Error("accepted modified", field)
		}
	}
	for _, raw := range [][]byte{append(bytes.Clone(data), 'x'), append([]byte(`{"authority":"",`), data[1:]...), append([]byte(`{"Authority":"",`), data[1:]...)} {
		if verifyRoute(raw, nonce) != nil {
			t.Error("accepted ambiguous envelope")
		}
	}
}
