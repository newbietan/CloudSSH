package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	routeFile = "smart-route-v1"
	maxRoutes = 128
	maxTicket = 8192
)

type routeTicket struct {
	Site, Authority                   string
	ServerID                          int64
	Host                              string
	Port                              int
	Username, Fingerprint, AuthMethod string
	Purpose, Nonce                    string
	Expires                           int64
}

// Both wire objects are flat. Require each exact field once: encoding/json's
// normal struct matching also accepts duplicate and case-folded keys.
func readRouteObject(data []byte, fields map[string]any) bool {
	if !utf8.Valid(data) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return false
	}
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || fields[name] == nil || d.Decode(fields[name]) != nil {
			return false
		}
		delete(fields, name)
	}
	end, err := d.Token()
	return err == nil && end == json.Delim('}') && len(fields) == 0 && d.Decode(new(any)) == io.EOF
}

func routeBytes(encoding *base64.Encoding, value string, size int) []byte {
	if strings.ContainsAny(value, "\r\n") {
		return nil
	}
	raw, err := encoding.Strict().DecodeString(value)
	if err != nil || (size != 0 && len(raw) != size) {
		return nil
	}
	return raw
}

func validRouteSite(site string) bool {
	if !validSite(site) {
		return false
	}
	u, _ := url.Parse(site)
	if len(u.Hostname()) > 253 {
		return false
	}
	for _, label := range strings.Split(u.Hostname(), ".") {
		if !routeLabel.MatchString(label) {
			return false
		}
	}
	return true
}

// Status may also bind the local frame to a signed dial. Only the socket
// accepts measurements, and always requires its own single-use challenge.
func verifyRoute(data []byte, path, challenge string) *routeTicket {
	var t routeTicket
	var payload, signature string
	if len(data) > maxTicket || !readRouteObject(data, map[string]any{
		"payload": &payload, "signature": &signature, "authority": &t.Authority,
	}) {
		return nil
	}
	x, y := elliptic.Unmarshal(elliptic.P256(), routeBytes(base64.RawURLEncoding, t.Authority, 65))
	sig := routeBytes(base64.RawURLEncoding, signature, 64)
	if x == nil || sig == nil {
		return nil
	}
	pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}
	if !ecdsa.Verify(pub, digest("cloudssh-smart-route-v1."+payload), new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return nil
	}
	if !readRouteObject(routeBytes(base64.RawURLEncoding, payload, 0), map[string]any{
		"site": &t.Site, "serverId": &t.ServerID, "host": &t.Host, "port": &t.Port,
		"username": &t.Username, "fingerprint": &t.Fingerprint, "authMethod": &t.AuthMethod,
		"purpose": &t.Purpose, "nonce": &t.Nonce, "expires": &t.Expires,
	}) {
		return nil
	}
	lifetime := time.Minute
	switch t.Purpose {
	case "enroll":
		if path == "/route-ssh" || len(t.Nonce) < 16 || len(t.Nonce) > 128 || routeBytes(base64.RawURLEncoding, t.Nonce, 0) == nil {
			return nil
		}
		lifetime = 5 * time.Minute
	case "dial", "measure":
		status := path == "/route-status" && t.Purpose == "dial"
		socket := path == "/route-ssh" && challenge == t.Nonce
		if (!status && !socket) || routeBytes(base64.RawURLEncoding, t.Nonce, 32) == nil {
			return nil
		}
	default:
		return nil
	}
	now := time.Now().UnixMilli()
	fp, ok := strings.CutPrefix(t.Fingerprint, "SHA256:")
	if t.Expires <= now || t.Expires > now+lifetime.Milliseconds() || !validRouteSite(t.Site) ||
		t.ServerID < 1 || t.ServerID > 1<<53-1 || !validRouteHost(t.Host) || !allowedPort(t.Port) ||
		len(t.Username) > 256 || strings.TrimSpace(t.Username) == "" || strings.ContainsRune(t.Username, utf8.RuneError) || strings.IndexFunc(t.Username, unicode.IsControl) >= 0 ||
		!ok || routeBytes(base64.RawStdEncoding, fp, 32) == nil ||
		(t.AuthMethod != "none" && t.AuthMethod != "password" && t.AuthMethod != "publickey") {
		return nil
	}
	return &t
}

// Persist only hashes of exact identities, never tickets, usernames or targets.
func (t *routeTicket) grantID() string {
	data, _ := json.Marshal([]any{t.Site, t.Authority, t.ServerID, t.Host, t.Port, t.Fingerprint, t.Username, t.AuthMethod})
	return base64.RawURLEncoding.EncodeToString(digest(string(data)))
}

func (b *bridge) routeGrants() (map[string]bool, bool) {
	path := filepath.Join(b.dir, routeFile)
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return make(map[string]bool), true
	}
	if err != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) ||
		info.Size() == 0 || info.Size() > maxRoutes*52 {
		return nil, false
	}
	data, err := os.ReadFile(path)
	var grants map[string]bool
	if err != nil || json.Unmarshal(data, &grants) != nil || grants == nil || len(grants) > maxRoutes {
		return nil, false
	}
	for id, value := range grants {
		if routeBytes(base64.RawURLEncoding, id, 32) == nil || !value {
			return nil, false
		}
	}
	// Reject duplicate keys or anything other than the format written below.
	canonical, _ := json.Marshal(grants)
	return grants, bytes.Equal(data, canonical)
}

func (b *bridge) routeGrant(t *routeTicket, action string) (bool, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	grants, ok := b.routeGrants()
	if !ok || t.Expires <= time.Now().UnixMilli() {
		return false, false
	}
	id := t.grantID()
	switch action {
	case "/route-allow":
		if grants[id] {
			return true, true
		}
		if len(grants) >= maxRoutes {
			return false, false
		}
		grants[id] = true
	case "/route-revoke":
		if !grants[id] {
			return false, true
		}
		delete(grants, id)
	case "/route-status":
		return grants[id], true
	default:
		return false, false
	}
	data, _ := json.Marshal(grants)
	saved := save(b.dir, routeFile, data) == nil
	return saved && grants[id], saved
}

func routeSource(r *http.Request, path string) bool {
	return len(r.Header.Values("Sec-Fetch-Site")) == 1 && r.Header.Get("Sec-Fetch-Site") == "same-origin" &&
		len(r.Header.Values("Referer")) == 1 && r.Referer() == origin+path
}

func (b *bridge) routePost(w http.ResponseWriter, r *http.Request) {
	if len(r.Header.Values("Content-Type")) != 1 || r.Header.Get("Content-Type") != "application/json" ||
		(r.URL.Path == "/route-allow" && !routeSource(r, "/route-approve")) ||
		(r.URL.Path != "/route-allow" && !routeSource(r, "/route")) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxTicket))
	t := verifyRoute(data, r.URL.Path, "")
	if err != nil || t == nil {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	allowed, ok := b.routeGrant(t, r.URL.Path)
	if !ok {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if r.URL.Path == "/route-status" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]bool{"allowed": allowed})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
