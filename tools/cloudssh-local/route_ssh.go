package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// IsGlobalUnicast alone includes private, documentation and transition space.
var routeExcluded = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("168.63.129.16/32"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("192.31.196.0/24"),
	netip.MustParsePrefix("192.52.193.0/24"), netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.175.48.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("2620:4f:8000::/48"), netip.MustParsePrefix("3ffe::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

func publicRouteIP(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" || ip.Is4In6() {
		return false
	}
	if ip.Is6() {
		a := ip.As16()
		// Only 2000::/3, excluding ISATAP interface identifiers.
		if a[0]&0xe0 != 0x20 || ((a[8] == 0 || a[8] == 2) && a[9] == 0 && a[10] == 0x5e && a[11] == 0xfe) {
			return false
		}
	}
	for _, prefix := range routeExcluded {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

var routeLabel = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

func validRouteHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return publicRouteIP(ip)
	}
	if len(host) > 253 {
		return false
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return false
	}
	for _, label := range labels {
		if !routeLabel.MatchString(label) {
			return false
		}
	}
	tld := strings.ToLower(labels[len(labels)-1])
	switch tld {
	case "localhost", "local", "internal", "test", "invalid", "example", "onion", "arpa", "lan", "home":
		return false
	}
	return tld[0] >= 'a' && tld[0] <= 'z'
}

// Query an absolute name (no local search domains), check the whole result,
// and return just one literal so connect cannot re-resolve or follow redirects.
func (b *bridge) routeTarget(ctx context.Context, host string, port int) (string, string) {
	if !allowedPort(port) || !validRouteHost(host) {
		return "", "target"
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		ips, err := b.lookup(ctx, "ip", host+".")
		if err != nil {
			return "", dialFailure(err)
		}
		if len(ips) == 0 || len(ips) > 64 {
			return "", "target"
		}
		for _, answer := range ips {
			if !publicRouteIP(answer) {
				return "", "target"
			}
		}
		ip = ips[0]
	}
	return netip.AddrPortFrom(ip, uint16(port)).String(), ""
}

type routeMeasure struct {
	host string
	port int
	at   time.Time
}

// Failures consume the same budget. Changing site, signing key, pin or account
// never buys an additional measurement of the same endpoint.
func (b *bridge) allowMeasure(host string, port int, now time.Time) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		host = ip.String()
	}
	host = strings.ToLower(host)
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(b.measures) > 0 && now.Sub(b.measures[0].at) >= time.Minute {
		b.measures = b.measures[1:]
	}
	if len(b.measures) >= 10 {
		return false
	}
	for _, m := range b.measures {
		if now.Sub(m.at) < time.Second || (host == m.host && port == m.port && now.Sub(m.at) < 30*time.Second) {
			return false
		}
	}
	b.measures = append(b.measures, routeMeasure{host, port, now})
	return true
}

func (b *bridge) routeSSH(w http.ResponseWriter, r *http.Request) {
	ws, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(maxTicket + 128)
	initial, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	nonce := secret()
	if ws.Write(initial, websocket.MessageText, []byte(nonce)) != nil {
		return
	}
	kind, data, err := ws.Read(initial)
	if err != nil {
		return
	}
	var ticket json.RawMessage
	var permit string
	if kind != websocket.MessageText || !readRouteObject(data, map[string]any{"ticket": &ticket, "permit": &permit}) {
		ws.Close(websocket.StatusPolicyViolation, "denied")
		return
	}
	t := verifyRoute(ticket, nonce)
	if t == nil || !b.trust.claim(permit, t) {
		ws.Close(websocket.StatusPolicyViolation, "denied")
		return
	}
	if t.Purpose == "measure" && !b.allowMeasure(t.Host, t.Port, time.Now()) {
		b.trust.discard(permit)
		ws.Close(websocket.StatusPolicyViolation, "denied")
		return
	}
	timeout := 10 * time.Second
	if t.Purpose == "measure" {
		timeout = 3 * time.Second
	}
	ctx, stop := context.WithTimeout(b.sessions, timeout)
	defer stop()
	target, failure := b.routeTarget(ctx, t.Host, t.Port)
	// Recheck trust, revocation and expiry after potentially slow DNS.
	if !b.trust.finish(permit, t) {
		ws.Close(websocket.StatusPolicyViolation, "denied")
		return
	}
	if failure != "" {
		ws.Close(websocket.StatusTryAgainLater, failure)
		return
	}
	start := time.Now()
	conn, err := b.dial(ctx, "tcp", target)
	if err != nil {
		ws.Close(websocket.StatusTryAgainLater, dialFailure(err))
		return
	}
	if t.Purpose == "measure" {
		timing, failure := measureRoute(ctx, conn, start)
		if failure != "" {
			ws.Close(websocket.StatusTryAgainLater, failure)
			return
		}
		if ws.Write(ctx, websocket.MessageText, timing) == nil {
			ws.Close(websocket.StatusNormalClosure, "")
		}
		return
	}
	defer conn.Close()
	openRelay(b.sessions, ws, conn)
}

var routeIdentification = regexp.MustCompile(`^SSH-(?:2\.0|1\.99)-[!-~]+(?: [^\x00\r\n]*)?\r?\n$`)

// Never write to the server or read client data during measurement. Close the
// TCP connection before returning even if the browser stalls its WS handshake.
func measureRoute(ctx context.Context, conn net.Conn, start time.Time) ([]byte, string) {
	tcp := time.Since(start)
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if conn.SetReadDeadline(deadline) != nil {
		return nil, "unreachable"
	}
	banner, ok := sshBanner(bufio.NewReader(conn))
	elapsed := time.Since(start)
	if !time.Now().Before(deadline) || ctx.Err() != nil {
		return nil, "timeout"
	}
	if !ok || !routeIdentification.Match(banner) {
		return nil, "target"
	}
	timing, _ := json.Marshal(map[string]float64{"tcpMs": tcp.Seconds() * 1000, "bannerMs": elapsed.Seconds() * 1000})
	return timing, ""
}
