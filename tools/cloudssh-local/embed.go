package main

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Never reflect an arbitrary URL into a frame-ancestors directive. Only an
// explicit install command may select an embedding site; web callers cannot.
var siteName = regexp.MustCompile(`^[a-z0-9.-]+$`)

func validSite(site string) bool {
	u, err := url.Parse(site)
	if err != nil || len(site) > 300 || u.Scheme != "https" || site != "https://"+u.Host || !siteName.MatchString(u.Hostname()) {
		return false
	}
	if u.Host != u.Hostname() {
		port, err := strconv.Atoi(u.Port())
		return err == nil && port > 0 && port <= 65535 && strconv.Itoa(port) == u.Port()
	}
	return true
}

func (b *bridge) embedSite() string {
	data, err := os.ReadFile(filepath.Join(b.dir, "site"))
	if err != nil || !validSite(string(data)) {
		return ""
	}
	return string(data)
}

// A credentialless HEAD on the exact root discloses only component availability
// and whether this caller can embed it. No keys, account, target or pairing state.
func (b *bridge) probe(w http.ResponseWriter, r *http.Request) {
	site := r.Header.Get("Origin")
	if len(r.Header.Values("Origin")) != 1 || !validSite(site) || r.URL.Path != "/" ||
		r.Header.Get("Access-Control-Request-Headers") != "" ||
		(r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "HEAD") {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	h := w.Header()
	h.Set("Vary", "Origin")
	h.Set("Access-Control-Allow-Origin", site)
	if r.Method == http.MethodOptions {
		h.Set("Access-Control-Allow-Methods", "HEAD")
		if r.Header.Get("Access-Control-Request-Private-Network") == "true" {
			h.Set("Access-Control-Allow-Private-Network", "true")
		}
	} else {
		h.Set("Access-Control-Expose-Headers", "X-CloudSSH-Local")
		state := "standalone"
		if b.embedSite() == site {
			state = "embed-v1"
		}
		h.Set("X-CloudSSH-Local", state)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (b *bridge) frameHeaders(h http.Header, r *http.Request) {
	if r.URL.Path != "/" || r.Header.Get("Sec-Fetch-Dest") != "iframe" {
		return
	}
	site := b.embedSite()
	if site == "" || r.Referer() != site+"/" {
		return
	}
	// CSP checks the entire ancestor chain, not just the untrusted Referer.
	h.Del("X-Frame-Options")
	h.Set("Content-Security-Policy", strings.Replace(h.Get("Content-Security-Policy"), "frame-ancestors 'none'", "frame-ancestors "+site, 1))
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
}
