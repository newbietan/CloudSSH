package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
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
		"purpose": "enroll", "nonce": secret(), "expires": time.Now().Add(50 * time.Second).UnixMilli(),
	}
	for k, v := range changes {
		fields[k] = v
	}
	data, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	payload := base64.RawURLEncoding.EncodeToString(data)
	r, s, err := ecdsa.Sign(rand.Reader, key, digest("cloudssh-smart-route-v1."+payload))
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

func postRoute(b *bridge, path string, data []byte, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", path, bytes.NewReader(data))
	r.Host = address
	r.Header.Set("Origin", origin)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set("Referer", origin+"/route")
	if path == "/route-allow" {
		r.Header.Set("Referer", origin+"/route-approve")
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	return w
}

func TestRouteGrants(t *testing.T) {
	dir := t.TempDir()
	b := newBridge(dir, nil)
	defer b.revoke()
	key, _ := device(t)
	other, _ := device(t)
	enroll := signedRoute(t, key, nil)
	dial := signedRoute(t, key, map[string]any{"purpose": "dial"})
	status := func(ticket []byte, allowed bool) {
		t.Helper()
		w := postRoute(b, "/route-status", ticket, nil)
		var got map[string]bool
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || !maps.Equal(got, map[string]bool{"allowed": allowed}) ||
			w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatal("unexpected status", w.Code)
		}
	}
	status(enroll, false)
	for _, action := range []string{"/route-allow", "/route-revoke"} {
		if postRoute(b, action, dial, nil).Code != 403 {
			t.Fatal("dial used as enrollment", action)
		}
	}
	if postRoute(b, "/route-status", signedRoute(t, key, map[string]any{"purpose": "measure"}), nil).Code != 403 {
		t.Fatal("measurement exposed grant")
	}
	allow := func() {
		w := postRoute(b, "/route-allow", enroll, nil)
		if w.Code != 204 || w.Body.Len() != 0 {
			t.Fatal("allow", w.Code)
		}
	}
	allow()
	status(enroll, true)
	file := filepath.Join(dir, routeFile)
	if info, err := os.Stat(file); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) {
		t.Fatal("insecure grant file", err)
	}
	b = newBridge(dir, nil)
	defer b.revoke()
	status(dial, true)
	allow()
	status(enroll, true)
	for _, path := range []string{"/route-allow", "/route-status", "/route-revoke"} {
		for k, v := range map[string]string{"Origin": "https://cloudssh.test", "Content-Type": "text/plain", "Sec-Fetch-Site": "cross-site", "Referer": origin + "/devices"} {
			w := postRoute(b, path, enroll, map[string]string{k: v})
			if w.Code != http.StatusForbidden || w.Body.Len() != 0 {
				t.Fatal("untrusted request", path, k)
			}
		}
	}
	status(signedRoute(t, other, nil), false)
	for field, value := range map[string]any{"site": "https://other.test", "serverId": 2, "host": "other.example.com", "port": 2222, "username": "admin", "fingerprint": "SHA256:" + base64.RawStdEncoding.EncodeToString(digest("other")), "authMethod": "none"} {
		mismatch := signedRoute(t, key, map[string]any{field: value})
		status(mismatch, false)
		if postRoute(b, "/route-revoke", mismatch, nil).Code != 204 {
			t.Fatal("revoke", field)
		}
	}
	status(dial, true)
	if postRoute(b, "/route-revoke", enroll, nil).Code != 204 {
		t.Fatal("revoke")
	}
	status(dial, false)
	if err := os.WriteFile(file, []byte("not a grant"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/route-allow", "/route-status", "/route-revoke"} {
		if postRoute(b, path, enroll, nil).Code != 403 {
			t.Fatal("corrupt grant file accepted", path)
		}
	}
}

func TestRouteGrantLimit(t *testing.T) {
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	grants := make(map[string]bool)
	for i := 0; i < maxRoutes; i++ {
		grants[base64.RawURLEncoding.EncodeToString(digest(strconv.Itoa(i)))] = true
	}
	data, _ := json.Marshal(grants)
	if err := save(b.dir, routeFile, data); err != nil {
		t.Fatal(err)
	}
	key, _ := device(t)
	if postRoute(b, "/route-allow", signedRoute(t, key, nil), nil).Code != 403 {
		t.Fatal("unbounded grants")
	}
}

func TestRouteTicketValidation(t *testing.T) {
	key, _ := device(t)
	for k, v := range map[string]any{"site": "https://bad..site", "serverId": 1.5, "host": "10.1.1.1", "port": 443, "username": "a\nb", "fingerprint": "SHA256:invalid", "authMethod": "interactive", "purpose": "unexpected", "nonce": "bad", "expires": time.Now().Add(6 * time.Minute).UnixMilli(), "unknown": true} {
		if verifyRoute(signedRoute(t, key, map[string]any{k: v}), "/route-allow", "") != nil {
			t.Error("accepted invalid field", k)
		}
	}
	if verifyRoute(signedRoute(t, key, map[string]any{"expires": time.Now().UnixMilli()}), "/route-allow", "") != nil {
		t.Error("expired enrollment")
	}
	for _, field := range []string{"payload", "authority", "signature"} {
		var ticket map[string]string
		json.Unmarshal(signedRoute(t, key, nil), &ticket)
		ticket[field] = secret()
		raw, _ := json.Marshal(ticket)
		if verifyRoute(raw, "/route-allow", "") != nil {
			t.Error("accepted modified", field)
		}
	}
	data := signedRoute(t, key, nil)
	for _, raw := range [][]byte{append(bytes.Clone(data), 'x'), append([]byte(`{"authority":"",`), data[1:]...), append([]byte(`{"Authority":"",`), data[1:]...)} {
		if verifyRoute(raw, "/route-allow", "") != nil {
			t.Error("accepted ambiguous envelope")
		}
	}
}
