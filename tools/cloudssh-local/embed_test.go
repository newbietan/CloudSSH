package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFramePermission(t *testing.T) {
	const site = "https://cloudssh.test:4433"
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
	if request("HEAD", "/", site, "empty").Get("X-CloudSSH-Local") != "standalone" {
		t.Fatal("unexpected default permission")
	}
	if err := save(b.dir, "site", []byte(site)); err != nil {
		t.Fatal(err)
	}
	if request("HEAD", "/", site, "empty").Get("X-CloudSSH-Local") != "embed-v1" {
		t.Fatal("site not recognized")
	}
	if request("HEAD", "/", site+".evil", "empty").Get("X-CloudSSH-Local") == "embed-v1" {
		t.Fatal("wrong site recognized")
	}
	if request("GET", "/", site, "iframe").Get("Content-Security-Policy") == "" {
		t.Fatal("missing CSP")
	}
	for _, tc := range [][4]string{{"GET", "/", site, "iframe"}, {"GET", "/", site, "document"}, {"GET", "/", "https://evil.test", "iframe"}, {"GET", "/assets/engine.js", site, "iframe"}, {"HEAD", "/pair", site, "empty"}, {"HEAD", "/?q=1", site, "empty"}, {"POST", "/pair", site, "empty"}, {"GET", "/ssh", site, "empty"}, {"HEAD", "/", "null", "empty"}} {
		h := request(tc[0], tc[1], tc[2], tc[3])
		if h.Get("Access-Control-Allow-Origin") != "" {
			t.Fatal("unexpected CORS", tc)
		}
		want := "'none'"
		if tc[1] == "/" && tc[2] == site && tc[3] == "iframe" {
			want = site
		} else if h.Get("X-Frame-Options") != "DENY" {
			t.Fatal("embedding allowed", tc)
		}
		if !strings.Contains(h.Get("Content-Security-Policy"), "frame-ancestors "+want+";") {
			t.Fatal("frame policy", tc)
		}
	}
}
