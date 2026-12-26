package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const maxTicket = 8192

type routeTicket struct {
	Site, Authority                   string
	ServerID                          int64
	Host                              string
	Port                              int
	Username, Fingerprint, AuthMethod string
	Purpose, Nonce                    string
	Expires                           int64
}

// Require each exact field once: encoding/json's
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
	if !strings.HasPrefix(site, "https://") || !validSite(site) {
		return false
	}
	u, _ := url.Parse(site)
	if u.Port() == "443" || strings.Contains(u.Host, "[") || len(u.Hostname()) > 253 {
		return false
	}
	labels := strings.Split(u.Hostname(), ".")
	for _, label := range labels {
		if !routeLabel.MatchString(label) {
			return false
		}
	}
	// Browsers normalize short, octal and hexadecimal IPv4 addresses.
	last := labels[len(labels)-1]
	if strings.Trim(last, "0123456789") == "" || (strings.HasPrefix(last, "0x") && strings.Trim(last[2:], "0123456789abcdef") == "") {
		ip, err := netip.ParseAddr(u.Hostname())
		return err == nil && ip.Is4()
	}
	return true
}

func verifyRoute(data []byte, challenge string) *routeTicket {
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
	if !ecdsa.Verify(pub, digest("cloudssh-smart-route-v2."+payload), new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return nil
	}
	if !readRouteObject(routeBytes(base64.RawURLEncoding, payload, 0), map[string]any{
		"site": &t.Site, "serverId": &t.ServerID, "host": &t.Host, "port": &t.Port,
		"username": &t.Username, "fingerprint": &t.Fingerprint, "authMethod": &t.AuthMethod,
		"purpose": &t.Purpose, "nonce": &t.Nonce, "expires": &t.Expires,
	}) {
		return nil
	}
	if (t.Purpose != "dial" && t.Purpose != "measure") || t.Nonce != challenge || routeBytes(base64.RawURLEncoding, t.Nonce, 32) == nil {
		return nil
	}
	now := time.Now().UnixMilli()
	fp, ok := strings.CutPrefix(t.Fingerprint, "SHA256:")
	if t.Expires <= now || t.Expires > now+time.Minute.Milliseconds() || !validRouteSite(t.Site) ||
		t.ServerID < 1 || t.ServerID > 1<<53-1 || !validRouteHost(t.Host) || !allowedPort(t.Port) ||
		len(t.Username) > 256 || strings.TrimSpace(t.Username) == "" || strings.ContainsRune(t.Username, utf8.RuneError) || strings.IndexFunc(t.Username, unicode.IsControl) >= 0 ||
		!ok || routeBytes(base64.RawStdEncoding, fp, 32) == nil ||
		(t.AuthMethod != "none" && t.AuthMethod != "password" && t.AuthMethod != "publickey") {
		return nil
	}
	return &t
}
