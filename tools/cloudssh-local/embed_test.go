package main

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestFrameProbeBudget(t *testing.T) {
	const trusted = "https://cloudssh.test"
	dir := t.TempDir()
	setup := newBridge(dir, nil)
	defer setup.revoke()
	approveSite(t, setup, trusted)
	b := newBridge(dir, func() { t.Fatal("unexpected stop") })
	defer b.revoke()
	probe := func(method, site string) int {
		r := httptest.NewRequest(method, "/", nil)
		r.Host = address
		r.Header.Set("Origin", site)
		if method == "OPTIONS" {
			r.Header.Set("Access-Control-Request-Method", "HEAD")
		}
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code == 429 && (w.Header().Get("X-CloudSSH-Site-Request") != "" || w.Header().Get("X-CloudSSH-Route-Permit") != "" || w.Header().Get("X-CloudSSH-Network") != "") {
			t.Fatal("rejected probe exposed capabilities")
		}
		return w.Code
	}
	const next = "https://next.test"
	if probe("OPTIONS", next) != 204 || len(b.trust.frames) != 0 {
		t.Fatal("preflight enabled a frame")
	}
	for i := 0; i < 32; i++ {
		if probe("HEAD", "https://site"+strconv.Itoa(i)+".test") != 204 {
			t.Fatal("probe rejected", i)
		}
	}
	if probe("HEAD", next) != 429 || len(b.trust.frames) != 32 || len(b.trust.trustedFrames) != 0 || len(b.trust.requests) != 32 {
		t.Fatal("unbounded frame grants")
	}
	// Even rapid trust-list turnover must not grow the reserve or block a new site.
	for i := 0; i < maxSites; i++ {
		b.trust.trustedFrames["https://revoked"+strconv.Itoa(i)+".test"] = time.Now().Add(15 * time.Second)
	}
	_, permit := probeSite(t, b, trusted)
	if permit == "" || len(b.trust.trustedFrames) != maxSites || probe("HEAD", trusted+":8443") != 429 || probe("HEAD", "https://site0.test") != 204 {
		t.Fatal("trusted probes must not share or evict ordinary slots")
	}
	sitePOST(t, b, `{"action":"revoke","site":"`+trusted+`"}`, 204)
	if probe("HEAD", trusted) != 429 || len(b.trust.permits) != 0 {
		t.Fatal("revocation did not end reserved admission")
	}
	b.trust.frames["https://site0.test"] = time.Now().Add(-time.Second)
	if probe("HEAD", next) != 204 || len(b.trust.frames) != 32 {
		t.Fatal("could not reuse expired slot")
	}
	if len(b.pending) != 0 {
		t.Fatal("a probe must not authorize any connection")
	}
}

func TestFramePermission(t *testing.T) {
	const site = "https://cloudssh.test:4433"
	// Also exercise a clean checkout before the offline builder has run.
	id, order := buildID, buildOrder
	defer func() { buildID, buildOrder = id, order }()
	buildID, buildOrder = "123456789abcdef012345678", "42"
	for _, input := range []string{"null", "http://a.test", "https://", "https://*.test", "https://user@a.test", site + "/", site + "?q=x", site + "#x", site + " 'unsafe-inline'", "https://a.test;", "https://a.test:70000", "https://a.test:0", "https://a.test\nx"} {
		if validSite(input) {
			t.Errorf("unsafe site %q", input)
		}
	}
	b := newBridge(t.TempDir(), func() { t.Fatal("unexpected stop") })
	defer b.revoke()
	request := func(method, path, caller, dest string) http.Header {
		r := httptest.NewRequest(method, path, nil)
		r.Host = address
		r.Header.Set("Origin", caller)
		r.Header.Set("Referer", caller+"/")
		r.Header.Set("Sec-Fetch-Dest", dest)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Fatal("credentialed cross-origin access")
		}
		if method == "HEAD" && w.Body.Len() != 0 {
			t.Fatal("status leaked body")
		}
		return w.Header()
	}
	if request("GET", "/", site, "iframe").Get("X-Frame-Options") != "DENY" {
		t.Fatal("unsolicited frame")
	}
	for _, name := range []string{site, "https://second.test", "http://localhost:8787"} {
		h := request("HEAD", "/", name, "empty")
		features := "early-pong device-cards device-edit unified-tabs"
		if strings.HasPrefix(name, "https://") {
			features += " site-trust-v1"
			if routeBytes(base64.RawURLEncoding, h.Get("X-CloudSSH-Site-Request"), 32) == nil ||
				!strings.Contains(h.Get("Access-Control-Expose-Headers"), "X-CloudSSH-Site-Request, X-CloudSSH-Route-Permit") {
				t.Fatal("missing consent request or CORS exposure")
			}
		} else if h.Get("X-CloudSSH-Site-Request") != "" {
			t.Fatal("HTTP development site received a consent request")
		}
		if h.Get("X-CloudSSH-Local") != "embed-v1" || h.Get("X-CloudSSH-Session") != "single-use" || h.Get("X-CloudSSH-Vault") != "v1" ||
			h.Get("X-CloudSSH-Credentials") != "browser-key" || h.Get("X-CloudSSH-Features") != features || h.Get("X-CloudSSH-Route-Permit") != "" ||
			!strings.Contains(h.Get("Access-Control-Expose-Headers"), "X-CloudSSH-Features") {
			t.Fatal("unavailable", name)
		}
		if h.Get("X-CloudSSH-Build") != buildID || h.Get("X-CloudSSH-Build-Order") != buildOrder ||
			!strings.Contains(h.Get("Access-Control-Expose-Headers"), "X-CloudSSH-Build, X-CloudSSH-Build-Order") {
			t.Fatal("missing component build", name)
		}
		if !strings.Contains(request("GET", "/", name, "iframe").Get("Content-Security-Policy"), "frame-ancestors "+name+";") {
			t.Fatal("site not isolated", name)
		}
	}
	b.trust.frames["https://second.test"] = time.Now().Add(-time.Second)
	if request("GET", "/", "https://second.test", "iframe").Get("X-Frame-Options") != "DENY" {
		t.Fatal("expired frame")
	}
	for _, tc := range [][4]string{{"GET", "/", site, "iframe"}, {"GET", "/saved", site, "iframe"}, {"GET", "/saved", site, "document"}, {"GET", "/devices", site, "iframe"}, {"GET", "/devices", site, "document"}, {"GET", "/devices", "https://evil.test", "iframe"}, {"GET", "/", site, "document"}, {"GET", "/", "https://evil.test", "iframe"}, {"GET", "/assets/engine.js", site, "iframe"}, {"HEAD", "/pair", site, "empty"}, {"HEAD", "/?q=1", site, "empty"}, {"POST", "/pair", site, "empty"}, {"POST", "/authorize", site, "empty"}, {"OPTIONS", "/authorize", site, "empty"}, {"GET", "/ssh", site, "empty"}, {"HEAD", "/", "null", "empty"}} {
		h := request(tc[0], tc[1], tc[2], tc[3])
		if h.Get("Access-Control-Allow-Origin") != "" || h.Get("X-CloudSSH-Build") != "" || h.Get("X-CloudSSH-Build-Order") != "" {
			t.Fatal("unexpected CORS or build metadata", tc)
		}
		want := "'none'"
		if (tc[1] == "/" || tc[1] == "/saved" || tc[1] == "/devices") && tc[2] == site && tc[3] == "iframe" {
			want = site
		} else if h.Get("X-Frame-Options") != "DENY" {
			t.Fatal("embedding allowed", tc)
		}
		if tc[1] == "/saved" && tc[3] == "iframe" &&
			!strings.Contains(strings.Join(h.Values("Content-Security-Policy"), ";"), "connect-src 'none'; worker-src 'none'") {
			t.Fatal("missing read-only policy")
		}
		if !strings.Contains(h.Get("Content-Security-Policy"), "frame-ancestors "+want+";") {
			t.Fatal("frame policy", tc)
		}
	}
}

func TestRouteFrameBoundary(t *testing.T) {
	const site = "https://cloudssh.test"
	b := newBridge(t.TempDir(), nil)
	defer b.revoke()
	request := func(method, path, dest string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Host = address
		r.Header.Set("Origin", site)
		r.Header.Set("Referer", site+"/")
		r.Header.Set("Sec-Fetch-Dest", dest)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		return w
	}
	if request("GET", "/route", "iframe").Code != 403 {
		t.Fatal("unsolicited route frame")
	}
	probe := request("HEAD", "/", "empty")
	if probe.Code != 204 || strings.Contains(probe.Header().Get("X-CloudSSH-Features"), "smart-route") || request("GET", "/route", "iframe").Code != 403 {
		t.Fatal("probe granted public routing")
	}
	approveSite(t, b, site)
	delete(b.trust.frames, site)
	if request("GET", "/route", "iframe").Code != 403 || !strings.Contains(request("HEAD", "/", "empty").Header().Get("X-CloudSSH-Features"), "smart-route-v3") || request("GET", "/route", "document").Code != 403 {
		t.Fatal("trusted route must still require a probe and an iframe")
	}
	// Before the offline build the embedded index may not exist yet.
	assetCode := request("GET", "/", "document").Code
	frame := request("GET", "/route", "iframe")
	if frame.Code != assetCode || !strings.Contains(frame.Header().Get("Content-Security-Policy"), "frame-ancestors "+site+";") || frame.Header().Get("X-Frame-Options") != "" {
		t.Fatal("route frame not isolated to probe site")
	}
	b.trust.trustedFrames[site] = time.Now().Add(-time.Second)
	if request("GET", "/route", "iframe").Code != 403 || request("HEAD", "/", "empty").Code != 204 {
		t.Fatal("trusted frames must expire and require a fresh probe")
	}
	for _, dest := range []string{"document", "iframe", "empty"} {
		w := request("GET", "/site-trust", dest)
		want := 403
		if dest == "document" {
			want = assetCode
		}
		if w.Code != want || w.Header().Get("X-Frame-Options") != "DENY" || !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Fatal("management frame policy", dest)
		}
	}
	sitePOST(t, b, `{"action":"revoke","site":"`+site+`"}`, 204)
	if request("GET", "/route", "iframe").Code != 403 || request("GET", "/devices", "iframe").Code != assetCode {
		t.Fatal("revocation must disable only public SSH")
	}
	if request("GET", "/route-approve", "document").Code != 404 {
		t.Fatal("obsolete approval document served")
	}
	for _, path := range []string{"/route-status", "/route-allow", "/route-revoke"} {
		r := httptest.NewRequest("POST", path, nil)
		r.Host = address
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatal("obsolete grant API", path)
		}
	}
}
