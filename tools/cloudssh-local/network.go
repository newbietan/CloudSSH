package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net"
	"slices"
	"time"
)

// Advisory only. Neither the process key nor any network observations persist.
var networkKey = []byte(secret())
var networkSlots = make(chan struct{}, 2)

const maxNetworkRoutes = 4096

// Revocation also clears permits. Recheck after the OS calls without keeping
// the site-trust lock held during a snapshot or consuming the permit.
func (s *siteTrust) networkPermitLive(site, permit string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.permits[permit]
	return p.site == site && !p.claimed && time.Now().Before(p.until)
}

func (b *bridge) networkToken(site string) string {
	// Never reuse a previous probe for a dial. Bound concurrent OS queries and
	// the HEAD delay even when the OS is slow or an adapter is disappearing.
	select {
	case networkSlots <- struct{}{}:
	default:
		return ""
	}
	result := make(chan string, 1)
	go func() {
		token := networkMAC(site, b.network())
		<-networkSlots
		result <- token
	}()
	select {
	case token := <-result:
		return token
	case <-time.After(150 * time.Millisecond):
		return ""
	}
}

func networkMAC(site string, records []string) string {
	if records == nil {
		return ""
	}
	slices.Sort(records)
	mac := hmac.New(sha256.New, networkKey)
	fmt.Fprintf(mac, "%d:%s", len(site), site)
	for _, record := range records {
		fmt.Fprintf(mac, "%d:%s", len(record), record)
	}
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func currentNetwork() []string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	records := interfaceRecords(interfaces, (*net.Interface).Addrs)
	if records == nil {
		return nil
	}
	// A missing or oversized route table leaves the interface signal usable.
	return append(records, networkRoutes()...)
}

func interfaceRecords(interfaces []net.Interface, addrs func(*net.Interface) ([]net.Addr, error)) []string {
	if len(interfaces) > 128 {
		return nil
	}
	records := make([]string, 0, len(interfaces))
	for _, iface := range interfaces {
		if iface.Flags&(net.FlagUp|net.FlagLoopback) != net.FlagUp {
			continue
		}
		// Keep addressless tunnels, but not hardware addresses or counters.
		flags := iface.Flags & (net.FlagRunning | net.FlagPointToPoint)
		records = append(records, fmt.Sprintf("i %d %d %d %q", iface.Index, iface.MTU, flags, iface.Name))
		addresses, err := addrs(&iface)
		if err != nil || len(records)+len(addresses) > 1024 {
			return nil
		}
		for _, addr := range addresses {
			if addr == nil {
				return nil
			}
			records = append(records, fmt.Sprintf("a %d %s", iface.Index, addr.String()))
		}
	}
	return records
}
