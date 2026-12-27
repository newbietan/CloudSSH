package main

import (
	"encoding/binary"
	"slices"
	"syscall"
	"testing"
)

func TestDarwinRoutes(t *testing.T) {
	// Three IPv4 sockaddrs make the next record only 4-byte aligned.
	route := func(gateway byte, flags, uses int32) []byte {
		header := syscall.RtMsghdr{
			Msglen:  syscall.SizeofRtMsghdr + 3*syscall.SizeofSockaddrInet4,
			Version: syscall.RTM_VERSION, Type: syscall.RTM_GET, Index: 2,
			Flags: syscall.RTF_UP | flags, Addrs: syscall.RTA_DST | syscall.RTA_GATEWAY | syscall.RTA_NETMASK, Use: uses,
		}
		data := make([]byte, header.Msglen)
		offset, err := binary.Encode(data, binary.NativeEndian, header)
		if err != nil {
			t.Fatal(err)
		}
		for i := offset; i < len(data); i += syscall.SizeofSockaddrInet4 {
			data[i], data[i+1] = syscall.SizeofSockaddrInet4, syscall.AF_INET
		}
		copy(data[offset+syscall.SizeofSockaddrInet4+4:], []byte{192, 0, 2, gateway})
		return data
	}
	base := route(1, 0, 1)
	first := darwinRoutes(base)
	cached := append(route(1, 0, 25), route(2, syscall.RTF_HOST|syscall.RTF_WASCLONED, 3)...)
	if len(first) != 1 || !slices.Equal(first, darwinRoutes(cached)) || slices.Equal(first, darwinRoutes(route(2, 0, 1))) {
		t.Fatal("expected only a changed default gateway to affect the route snapshot")
	}
	if darwinRoutes(base[:len(base)-1]) != nil || darwinRoutes(make([]byte, syscall.SizeofRtMsghdr)) != nil {
		t.Fatal("accepted invalid routing record length")
	}
}
