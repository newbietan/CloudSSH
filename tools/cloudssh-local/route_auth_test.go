package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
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

func probeSite(t *testing.T, b *bridge, site string) (string, string) {
	t.Helper()
	r := httptest.NewRequest("HEAD", "/", nil)
	r.Host = address
	r.Header.Set("Origin", site)
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	h := w.Header()
	features := h.Get("X-CloudSSH-Features")
	req, permit := h.Get("X-CloudSSH-Site-Request"), h.Get("X-CloudSSH-Route-Permit")
	if w.Code != 204 || w.Body.Len() != 0 || !strings.Contains(features, "site-trust-v1") || strings.Contains(features, "smart-route-v2") ||
		(permit != "") != strings.Contains(features, "smart-route-v3") || h.Get("Access-Control-Allow-Origin") != site ||
		routeBytes(base64.RawURLEncoding, req, 32) == nil || (permit != "" && routeBytes(base64.RawURLEncoding, permit, 32) == nil) {
		t.Fatal("invalid site probe")
	}
	return req, permit
}

func siteRequest(data string) *http.Request {
	r := httptest.NewRequest("POST", "/site-trust", strings.NewReader(data))
	r.Host = address
	r.Header.Set("Origin", origin)
	r.Header.Set("Referer", origin+"/site-trust")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set("Sec-Fetch-Dest", "empty")
	return r
}

func sitePOST(t *testing.T, b *bridge, body string, want int) string {
	t.Helper()
	w := httptest.NewRecorder()
	b.ServeHTTP(w, siteRequest(body))
	if w.Code != want || w.Header().Get("Access-Control-Allow-Origin") != "" || (want != 200 && w.Body.Len() != 0) {
		t.Fatalf("site POST status %d, want %d", w.Code, want)
	}
	return strings.TrimSpace(w.Body.String())
}

func inspectSite(t *testing.T, b *bridge, site, request string, trusted bool) string {
	t.Helper()
	var result struct {
		Site, Confirmation string
		Trusted            *bool
	}
	body := `{"action":"inspect","request":"` + request + `"}`
	reply := sitePOST(t, b, body, 200)
	if json.Unmarshal([]byte(reply), &result) != nil || result.Site != site || result.Trusted == nil || *result.Trusted != trusted || routeBytes(base64.RawURLEncoding, result.Confirmation, 32) == nil {
		t.Fatal("incorrect inspection result")
	}
	sitePOST(t, b, body, 403)
	return `{"action":"trust","confirmation":"` + result.Confirmation + `"}`
}

func approveSite(t *testing.T, b *bridge, site string) {
	t.Helper()
	req, permit := probeSite(t, b, site)
	if permit != "" {
		t.Fatal("permit before consent")
	}
	body := inspectSite(t, b, site, req, false)
	sitePOST(t, b, body, 204)
	sitePOST(t, b, body, 403)
}

func TestSiteTrustHTTPBoundary(t *testing.T) {
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	const list = `{"action":"list"}`
	for key, value := range map[string]string{"Origin": "https://cloudssh.test", "Referer": origin + "/route", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe", "Content-Type": "text/plain"} {
		for _, how := range []string{"duplicate", "wrong", "missing"} {
			r := siteRequest(list)
			want := 403
			switch how {
			case "duplicate":
				r.Header.Add(key, r.Header.Get(key))
			case "wrong":
				r.Header.Set(key, value)
			case "missing":
				r.Header.Del(key)
				if strings.HasPrefix(key, "Sec-Fetch-") {
					want = 200
				}
			}
			w := httptest.NewRecorder()
			b.ServeHTTP(w, r)
			if w.Code != want {
				t.Error("site header policy", key, how)
			}
		}
	}
	for _, data := range []string{`{"Action":"list"}`, `{"action":"list","action":"list"}`, `{"action":"list","site":""}`, `{"action":"trust","site":"https://cloudssh.test"}`, `{"action":"inspect","request":"` + secret() + `"}`, `{"action":"trust","confirmation":"` + secret() + `"}`, list + "{}", list + strings.Repeat(" ", 1024)} {
		sitePOST(t, b, data, 403)
	}
	if sitePOST(t, b, list, 200) != `{"sites":[]}` {
		t.Fatal("bad initial inventory")
	}
}

func TestRouteSites(t *testing.T) {
	dir := t.TempDir()
	b := newBridge(dir, nil)
	defer b.revoke()
	for _, site := range []string{"", "http://localhost:8787", "http://127.0.0.1", "https://user@host", "https://UPPER.test", "https://*.test", "https://a..test", "https://a.test/", "https://a.test?q", "https://a.test#x", "https://a.test:443", "https://a.test:080", "https://[a.test]:8443", "https://127.1", "https://0x7f000001"} {
		if req, permit, _ := b.trust.probe(site); req != "" || permit != "" {
			t.Errorf("noncanonical origin %q", site)
		}
	}
	const first, second = "https://cloudssh.test", "https://other.test:8443"
	approveSite(t, b, second)
	req, _ := probeSite(t, b, first)
	if again, _ := probeSite(t, b, first); again != req {
		t.Fatal("probe replaced pending consent")
	}
	body := inspectSite(t, b, first, req, false)
	sitePOST(t, b, `{"site":"https://other.test",`+body[1:], 403)
	stale, permit := probeSite(t, b, first)
	if permit != "" {
		t.Fatal("inspection trusted the site")
	}
	sitePOST(t, b, body, 204)
	sitePOST(t, b, `{"action":"inspect","request":"`+stale+`"}`, 403)
	if err := removeLocalFiles(dir, false); err != nil {
		t.Fatal(err)
	}
	restarted := newBridge(dir, nil)
	defer restarted.revoke()
	if sitePOST(t, restarted, `{"action":"list"}`, 200) != `{"sites":["https://cloudssh.test","https://other.test:8443"]}` || restarted.trust.trusted("https://other.test") || restarted.trust.trusted("https://sub.cloudssh.test") {
		t.Fatal("upgrade did not persist exact origins")
	}
	req, permit = probeSite(t, restarted, first)
	body = inspectSite(t, restarted, first, req, true)
	_, next := probeSite(t, restarted, first)
	_, other := probeSite(t, restarted, second)
	if permit == "" || next == "" || other == "" || permit == next {
		t.Fatal("missing fresh permits")
	}
	sitePOST(t, restarted, `{"action":"revoke","site":"`+first+`"}`, 204)
	approveSite(t, restarted, first)
	sitePOST(t, restarted, body, 403)
	if len(restarted.trust.permits) != 1 || restarted.trust.permits[other].site != second {
		t.Fatal("wrong permit invalidation")
	}
}

func TestSiteTokenLifetime(t *testing.T) {
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	const site = "https://cloudssh.test"
	old, _ := probeSite(t, b, site)
	b.trust.requests[old] = siteToken{site: site, until: time.Now().Add(20 * time.Second)}
	fresh, _ := probeSite(t, b, site)
	if old == fresh {
		t.Fatal("reused nearly expired link")
	}
	body := inspectSite(t, b, site, old, false)
	for id := range b.trust.confirmations {
		b.trust.confirmations[id] = siteToken{site: site, until: time.Now().Add(-time.Second)}
	}
	sitePOST(t, b, body, 403)
	b.trust.requests[fresh] = siteToken{site: site, until: time.Now().Add(-time.Second)}
	sitePOST(t, b, `{"action":"inspect","request":"`+fresh+`"}`, 403)
	approveSite(t, b, site)
	_, permit := probeSite(t, b, site)
	b.trust.permits[permit] = siteToken{site: site, until: time.Now().Add(-time.Second)}
	ticket := &routeTicket{Site: site, Expires: time.Now().Add(time.Minute).UnixMilli()}
	if b.trust.claim(permit, ticket) {
		t.Fatal("expired permit accepted")
	}
	_, permit = probeSite(t, b, site)
	if !b.trust.claim(permit, ticket) {
		t.Fatal("fresh permit rejected")
	}
	ticket.Expires = time.Now().UnixMilli()
	if b.trust.finish(permit, ticket) {
		t.Fatal("ticket expired during DNS")
	}
}

func TestSiteTokenBudget(t *testing.T) {
	tokens := make(siteTokens)
	live := siteToken{site: "https://cloudssh.test", until: time.Now().Add(time.Minute)}
	for i := 0; i < maxSiteTokens; i++ {
		tokens[strconv.Itoa(i)] = live
	}
	if tokens.issue(live) != "" || len(tokens) != maxSiteTokens {
		t.Fatal("exceeded token budget")
	}
	tokens["0"] = siteToken{}
	if tokens.issue(live) == "" || len(tokens) != maxSiteTokens || tokens.take("1") != live {
		t.Fatal("expired token not recycled or live token evicted")
	}
}

func TestSiteTrustStorage(t *testing.T) {
	dir := t.TempDir()
	b := newBridge(dir, nil)
	defer b.revoke()
	approveSite(t, b, "https://cloudssh.test")
	file := filepath.Join(dir, siteTrustFile)
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("insecure site file", err)
		}
		if err := os.Chmod(file, 0644); err != nil || readSites(dir) != nil {
			t.Fatal("unsafe permissions accepted", err)
		}
	}
	for _, data := range []string{"corrupt", "null", `["https://*.test"]`, `["https://a.test","https://a.test"]`, `["https://cloudssh.test","http://localhost"]`, strings.Repeat(" ", maxSiteBytes) + "[]"} {
		if err := save(dir, siteTrustFile, []byte(data)); err != nil || readSites(dir) != nil {
			t.Fatal("unsafe file accepted", err)
		}
		sitePOST(t, b, `{"action":"revoke","site":"https://cloudssh.test"}`, 403)
	}
	var sites []string
	for i := 0; i < maxSites; i++ {
		sites = append(sites, "https://site"+strconv.Itoa(i)+".test")
	}
	slices.Sort(sites)
	data, _ := json.Marshal(sites)
	if err := save(dir, siteTrustFile, data); err != nil {
		t.Fatal(err)
	}
	req, _ := probeSite(t, b, "https://extra.test")
	sitePOST(t, b, inspectSite(t, b, "https://extra.test", req, false), 403)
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
	if err := save(b.dir, "smart-route-v1", data); err != nil {
		t.Fatal(err)
	}
	id = base64.RawURLEncoding.EncodeToString(digest("cloudssh-smart-route-v2.site:" + ticket.Site))
	data, _ = json.Marshal(map[string]bool{id: true})
	if err := save(b.dir, "smart-route-v2", data); err != nil {
		t.Fatal(err)
	}
	approveSite(t, b, ticket.Site) // Must still require explicit consent.
	if err := removeLocalFiles(b.dir, true); err != nil {
		t.Fatal(err)
	}
	if files, err := os.ReadDir(b.dir); err != nil || len(files) != 0 {
		t.Fatal("uninstall left trust files", err)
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
