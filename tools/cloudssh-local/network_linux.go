package main

import (
	"bufio"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
)

func networkRoutes() []string {
	return append(procRoutes("/proc/net/route", false), procRoutes("/proc/net/ipv6_route", true)...)
}

// Read only kernel route fields, excluding reference counts, use and RTT.
func procRoutes(path string, ipv6 bool) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	s.Buffer(make([]byte, 1024), 1024)
	if !ipv6 {
		s.Scan() // Column names.
	}
	var records []string
	for n := 0; s.Scan(); n++ {
		if n >= maxNetworkRoutes {
			return nil
		}
		fields := strings.Fields(s.Text())
		if len(fields) < 10 {
			return nil
		}
		flags := fields[3]
		if ipv6 {
			flags = fields[8]
		}
		bits, err := strconv.ParseUint(flags, 16, 32)
		if err != nil {
			return nil
		}
		const skip = syscall.RTF_HOST | syscall.RTF_CACHE | syscall.RTF_DYNAMIC
		// /128 (hex prefix length) or /32 (hex mask), even without RTF_HOST.
		host := (ipv6 && fields[1] == "80") || (!ipv6 && fields[7] == "FFFFFFFF")
		if host || bits&(syscall.RTF_UP|skip) != syscall.RTF_UP {
			continue
		}
		if ipv6 {
			records = append(records, fmt.Sprintf("r6 %s %s", fields[9], strings.Join(fields[:6], " ")))
		} else {
			records = append(records, fmt.Sprintf("r4 %s %s/%s %s %s", fields[0], fields[1], fields[7], fields[2], fields[6]))
		}
	}
	if s.Err() != nil {
		return nil
	}
	return records
}
