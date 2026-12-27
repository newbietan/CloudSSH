package main

import (
	"encoding/binary"
	"fmt"
	"net/netip"
	"syscall"
)

func networkRoutes() []string {
	rib, err := syscall.RouteRIB(syscall.NET_RT_DUMP, 0)
	if err != nil || len(rib) > maxNetworkRoutes*512 {
		return nil
	}
	return darwinRoutes(rib)
}

func darwinRoutes(rib []byte) []string {
	var records []string
	for n := 0; len(rib) != 0; n++ {
		// Darwin aligns records to 4 bytes, not the 8-byte Go pointer
		// alignment assumed by syscall.ParseRoutingMessage on 64-bit hosts.
		var r syscall.RouteMessage
		size, err := binary.Decode(rib, binary.NativeEndian, &r.Header)
		end := int(r.Header.Msglen)
		if err != nil || n >= maxNetworkRoutes || end < size || end > len(rib) || end%4 != 0 ||
			r.Header.Version != syscall.RTM_VERSION {
			return nil
		}
		r.Data, rib = rib[size:end], rib[end:]
		// Ignore per-peer clones, ARP/NDP and redirects, not scoped defaults.
		const skip = syscall.RTF_HOST | syscall.RTF_WASCLONED | syscall.RTF_LLINFO | syscall.RTF_DYNAMIC
		if r.Header.Flags&(syscall.RTF_UP|skip) != syscall.RTF_UP {
			continue
		}
		addrs, err := syscall.ParseRoutingSockaddr(&r)
		if err != nil {
			return nil
		}
		dst := routeIP(addrs[syscall.RTAX_DST])
		if !dst.IsValid() || dst.IsMulticast() || dst.IsLoopback() {
			continue
		}
		flags := r.Header.Flags & (syscall.RTF_IFSCOPE | syscall.RTF_REJECT | syscall.RTF_BLACKHOLE)
		records = append(records, fmt.Sprintf("r %d %d %s %s %s", r.Header.Index, flags, dst,
			routeIP(addrs[syscall.RTAX_NETMASK]), routeIP(addrs[syscall.RTAX_GATEWAY])))
	}
	return records
}

func routeIP(addr syscall.Sockaddr) netip.Addr {
	switch sa := addr.(type) {
	case *syscall.SockaddrInet4:
		return netip.AddrFrom4(sa.Addr)
	case *syscall.SockaddrInet6:
		return netip.AddrFrom16(sa.Addr)
	}
	return netip.Addr{} // Link-layer gateway: the route's interface index suffices.
}
