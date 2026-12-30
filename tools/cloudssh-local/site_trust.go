package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"
)

const (
	siteTrustFile = "site-trust-v1"
	maxSites      = 128
	maxSiteBytes  = maxSites * 304 // validSite limits each origin to 300 ASCII bytes.
	maxSiteTokens = 512            // per purpose; never evict a live token for another probe
)

// The only persistent state is a canonical, sorted JSON array of HTTPS origins.
// Missing means empty. Never authorize from or overwrite an unsafe/corrupt file.
func readSites(dir string) []string {
	path := filepath.Join(dir, siteTrustFile)
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return []string{}
	}
	if err != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) || info.Size() > maxSiteBytes {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSiteBytes+1))
	var sites []string
	if err != nil || len(data) > maxSiteBytes || json.Unmarshal(data, &sites) != nil || sites == nil || len(sites) > maxSites {
		return nil
	}
	for i, site := range sites {
		if !validRouteSite(site) || (i > 0 && sites[i-1] >= site) {
			return nil
		}
	}
	canonical, _ := json.Marshal(sites)
	if !bytes.Equal(data, canonical) {
		return nil
	}
	return sites
}

type siteToken struct {
	site    string
	until   time.Time
	trusted bool // state observed at inspection
	claimed bool // single-use permit in DNS resolution
}

type siteTokens map[string]siteToken

func (tokens siteTokens) issue(token siteToken) string {
	now := time.Now()
	for id, old := range tokens {
		if !now.Before(old.until) {
			delete(tokens, id)
		}
	}
	if len(tokens) >= maxSiteTokens {
		return ""
	}
	id := secret()
	tokens[id] = token
	return id
}

func (tokens siteTokens) take(id string) siteToken {
	token := tokens[id]
	delete(tokens, id)
	if !time.Now().Before(token.until) {
		return siteToken{}
	}
	return token
}

// Separate from LAN authorizations. Serialize the entire read/modify/save and
// invalidation with probes, inspections and both sides of route resolution.
type siteTrust struct {
	dir           string
	mu            sync.Mutex
	frames        map[string]time.Time
	trustedFrames map[string]time.Time
	requests      siteTokens
	confirmations siteTokens
	permits       siteTokens
}

func newSiteTrust(dir string) *siteTrust {
	return &siteTrust{dir: dir, frames: make(map[string]time.Time), trustedFrames: make(map[string]time.Time),
		requests: make(siteTokens), confirmations: make(siteTokens), permits: make(siteTokens)}
}

func (s *siteTrust) trusted(site string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Contains(readSites(s.dir), site)
}

func (s *siteTrust) probe(site string) (request, permit string, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	routable := validRouteSite(site)
	var sites []string
	if routable {
		sites = readSites(s.dir)
	}
	now := time.Now()
	trusted, ok := s.rememberFrame(site, sites, now)
	if !ok || !routable {
		return "", "", ok
	}
	// A background HEAD must not invalidate an open consent link or extend its lifetime.
	for id, token := range s.requests {
		if token.site == site && token.until.Sub(now) >= 30*time.Second {
			request = id
			break
		}
	}
	if request == "" {
		request = s.requests.issue(siteToken{site: site, until: now.Add(10 * time.Minute)})
	}
	if trusted {
		permit = s.permits.issue(siteToken{site: site, until: now.Add(30 * time.Second)})
	}
	return request, permit, true
}

func (s *siteTrust) validPermit(p siteToken, t *routeTicket) bool {
	return p.site == t.Site && slices.Contains(readSites(s.dir), t.Site) &&
		time.Now().Before(p.until) && time.Now().UnixMilli() < t.Expires
}

// Keep a claimed permit until the post-DNS check. Its continued presence is
// the generation check: revoke deletes even in-flight permits, and subsequent
// approval cannot recreate them. Concurrent claims cannot both start DNS.
func (s *siteTrust) claim(id string, t *routeTicket) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.permits[id]
	if p.claimed || !s.validPermit(p, t) {
		return false
	}
	p.claimed = true
	s.permits[id] = p
	return true
}

func (s *siteTrust) finish(id string, t *routeTicket) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.permits.take(id)
	return p.claimed && s.validPermit(p, t)
}

func (s *siteTrust) discard(id string) {
	s.mu.Lock()
	delete(s.permits, id)
	s.mu.Unlock()
}

func (s *siteTrust) change(sites []string, site string, trust bool) bool {
	i, found := slices.BinarySearch(sites, site)
	if trust != found {
		if trust {
			if len(sites) >= maxSites {
				return false
			}
			sites = slices.Insert(sites, i, site)
		} else {
			sites = slices.Delete(sites, i, i+1)
		}
		data, _ := json.Marshal(sites)
		if save(s.dir, siteTrustFile, data) != nil {
			return false
		}
	} else if trust {
		return true
	}
	for _, tokens := range []siteTokens{s.requests, s.confirmations, s.permits} {
		for id, token := range tokens {
			if token.site == site {
				delete(tokens, id)
			}
		}
	}
	return true
}

func (s *siteTrust) action(data []byte) (any, bool) {
	var cmd struct{ Action string }
	if json.Unmarshal(data, &cmd) != nil {
		return nil, false
	}
	var value string
	fields := map[string]any{"action": &cmd.Action}
	switch cmd.Action {
	case "list":
	case "inspect":
		fields["request"] = &value
	case "trust":
		fields["confirmation"] = &value
	case "revoke":
		fields["site"] = &value
	default:
		return nil, false
	}
	if !readRouteObject(data, fields) {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sites := readSites(s.dir)
	if sites == nil {
		return nil, false
	}
	switch cmd.Action {
	case "list":
		return map[string]any{"sites": sites}, true
	case "inspect":
		r := s.requests.take(value)
		if r.site == "" {
			return nil, false
		}
		trusted := slices.Contains(sites, r.site)
		id := s.confirmations.issue(siteToken{site: r.site, trusted: trusted, until: time.Now().Add(3 * time.Minute)})
		return map[string]any{"site": r.site, "trusted": trusted, "confirmation": id}, id != ""
	case "trust":
		c := s.confirmations.take(value)
		return nil, c.site != "" && c.trusted == slices.Contains(sites, c.site) && s.change(sites, c.site, true)
	case "revoke":
		return nil, validRouteSite(value) && s.change(sites, value, false)
	}
	return nil, false
}

func fetchHeader(r *http.Request, key, want string) bool {
	values := r.Header.Values(key)
	return len(values) == 0 || (len(values) == 1 && values[0] == want)
}

// ServeHTTP has already enforced the exact loopback Host and Origin. Only the
// non-frameable management document may call this API, not the LAN/route UI.
func (s *siteTrust) post(w http.ResponseWriter, r *http.Request) {
	if len(r.Header.Values("Referer")) != 1 || r.Referer() != origin+"/site-trust" ||
		len(r.Header.Values("Content-Type")) != 1 || r.Header.Get("Content-Type") != "application/json" ||
		!fetchHeader(r, "Sec-Fetch-Site", "same-origin") || !fetchHeader(r, "Sec-Fetch-Dest", "empty") {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	if err != nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	reply, ok := s.action(data)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
	} else if reply == nil {
		w.WriteHeader(http.StatusNoContent)
	} else {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(reply)
	}
}
