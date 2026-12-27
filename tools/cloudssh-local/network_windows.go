package main

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

func networkRoutes() []string {
	var table *windows.MibIpForwardTable2
	if windows.GetIpForwardTable2(windows.AF_UNSPEC, &table) != nil || table == nil {
		return nil
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))
	if table.NumEntries > maxNetworkRoutes {
		return nil
	}
	var records []string
	for _, r := range table.Rows() {
		dst := routeIP(r.DestinationPrefix.Prefix)
		bits := r.DestinationPrefix.PrefixLength
		if r.Loopback != 0 || int(bits) >= 32*len(dst) {
			continue
		}
		records = append(records, fmt.Sprintf("r %d %x/%d %x %d", r.InterfaceIndex, dst, bits, routeIP(r.NextHop), r.Metric))
	}
	return records
}

// Only address words of the SOCKADDR_INET union, excluding flow and padding.
func routeIP(addr windows.RawSockaddrInet) []uint32 {
	switch addr.Family {
	case windows.AF_INET:
		return addr.Data[:1]
	case windows.AF_INET6:
		return addr.Data[1:5]
	}
	return nil
}
