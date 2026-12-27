package main

import (
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Only a canonical HTTPS origin (or a secure-context loopback development
// origin) may become a CSP source. No URL paths, credentials or wildcards.
var siteName = regexp.MustCompile(`^[a-z0-9.-]+$`)

// Only the offline builder emits this private metadata file. A source-only Go
// build can still run the HTTP boundary tests before the UI has been generated.
var buildID, buildOrder = func() (string, string) {
	data, _ := assets.ReadFile("web/dist/build.txt")
	id, order, _ := strings.Cut(strings.TrimSpace(string(data)), "\n")
	if !regexp.MustCompile(`^[0-9a-f]{24}$`).MatchString(id) {
		return "", ""
	}
	if !regexp.MustCompile(`^[1-9][0-9]{0,14}$`).MatchString(order) {
		order = ""
	}
	return id, order
}()

func validSite(site string) bool {
	if len(site) > 300 || site == origin {
		return false
	}
	u, err := url.Parse(site)
	if err != nil || site != u.Scheme+"://"+u.Host || !siteName.MatchString(u.Hostname()) {
		return false
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1")) {
		return false
	}
	if u.Host != u.Hostname() {
		port, err := strconv.Atoi(u.Port())
		return err == nil && port > 0 && port <= 65535 && strconv.Itoa(port) == u.Port()
	}
	return true
}

// The credentialless HEAD is the only cross-origin API. Remember the requesting
// origin briefly so a blind iframe cannot load an interactive document. A probe
// never grants trust; only a previously trusted site receives a route permit.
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
		b.mu.Lock()
		now := time.Now()
		for name, until := range b.frames {
			if !now.Before(until) {
				delete(b.frames, name)
			}
		}
		if _, present := b.frames[site]; !present && len(b.frames) >= 32 {
			b.mu.Unlock()
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		b.frames[site] = now.Add(15 * time.Second)
		b.mu.Unlock()
		h.Set("Access-Control-Expose-Headers", "X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features, X-CloudSSH-Build, X-CloudSSH-Build-Order, X-CloudSSH-Site-Request, X-CloudSSH-Route-Permit")
		if buildID != "" {
			h.Set("X-CloudSSH-Build", buildID)
			if buildOrder != "" {
				h.Set("X-CloudSSH-Build-Order", buildOrder)
			}
		}
		h.Set("X-CloudSSH-Local", "embed-v1")
		h.Set("X-CloudSSH-Session", "single-use")
		h.Set("X-CloudSSH-Vault", "v1")
		h.Set("X-CloudSSH-Credentials", "browser-key")
		features := "early-pong device-cards device-edit unified-tabs"
		request, permit := b.trust.probe(site)
		if request != "" {
			features += " site-trust-v1"
			h.Set("X-CloudSSH-Site-Request", request)
		}
		if permit != "" {
			features += " smart-route-v3"
			h.Set("X-CloudSSH-Route-Permit", permit)
			if len(r.Header.Values("Cookie")) == 0 && len(r.Header.Values("Authorization")) == 0 &&
				len(r.Header.Values("Proxy-Authorization")) == 0 {
				if token := b.networkToken(site); token != "" && b.trust.networkPermitLive(site, permit) {
					h.Set("X-CloudSSH-Network", token)
					h.Set("Access-Control-Expose-Headers", h.Get("Access-Control-Expose-Headers")+", X-CloudSSH-Network")
				}
			}
		}
		h.Set("X-CloudSSH-Features", features)
	}
	w.WriteHeader(http.StatusNoContent)
}

func frameOnly(path string) bool {
	return path == "/saved" || path == "/devices" || path == "/route"
}

func (b *bridge) frameHeaders(h http.Header, r *http.Request) {
	if (r.URL.Path != "/" && !frameOnly(r.URL.Path)) || r.Header.Get("Sec-Fetch-Dest") != "iframe" {
		return
	}
	site, ok := strings.CutSuffix(r.Referer(), "/")
	if !ok || !validSite(site) {
		return
	}
	b.mu.Lock()
	until := b.frames[site]
	b.mu.Unlock()
	if !time.Now().Before(until) || (r.URL.Path == "/route" && !b.trust.trusted(site)) {
		return
	}
	// Restrict the complete ancestor chain to this exact origin, never '*'.
	h.Del("X-Frame-Options")
	h.Set("Content-Security-Policy", strings.Replace(h.Get("Content-Security-Policy"), "frame-ancestors 'none'", "frame-ancestors "+site, 1))
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
}
