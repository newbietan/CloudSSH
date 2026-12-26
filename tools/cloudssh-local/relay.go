package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
)

func destination(host string, port int) (string, bool) {
	ip, err := netip.ParseAddr(host)
	if err != nil || ip.Zone() != "" || ip.Is4In6() || !ip.IsPrivate() || !allowedPort(port) {
		return "", false
	}
	return net.JoinHostPort(ip.String(), strconv.Itoa(port)), true
}

func allowedPort(port int) bool {
	// Match src/tcp-port-policy.ts.
	switch port {
	case 23, 80, 443, 25, 465, 587, 110, 143, 993, 995, 3306, 5432, 6379, 9200, 11211, 27017, 5060:
		return false
	}
	return port > 0 && port <= 65535
}

const clientHello = "SSH-2.0-CloudSSH_1.0\r\n"

// Until a valid SSH identification arrives the only outbound bytes permitted
// are a fixed identification string. Never forward client-selected HTTP etc.
func sshBanner(reader *bufio.Reader) ([]byte, bool) {
	for total := 0; total < 64*1024; {
		line, err := reader.ReadSlice('\n')
		total += len(line)
		if err != nil || len(line) > 255 || total > 64*1024 {
			return nil, false
		}
		if strings.HasPrefix(string(line), "SSH-") {
			return line, strings.HasPrefix(string(line), "SSH-2.0-") || strings.HasPrefix(string(line), "SSH-1.99-")
		}
	}
	return nil, false
}

func relay(parent context.Context, ws *websocket.Conn, conn net.Conn) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	hello, stop := context.WithTimeout(ctx, 12*time.Second)
	defer stop()
	conn.SetDeadline(time.Now().Add(12 * time.Second))
	kind, data, err := ws.Read(hello)
	if err != nil || kind != websocket.MessageBinary || string(data) != clientHello {
		return
	}
	if _, err := io.WriteString(conn, clientHello); err != nil {
		return
	}
	r := bufio.NewReader(conn)
	banner, ok := sshBanner(r)
	if !ok {
		ws.Close(websocket.StatusPolicyViolation, "banner")
		return
	}
	conn.SetDeadline(time.Time{})
	// The browser acknowledges a frame only when the SSH reader consumes it.
	// Bound in-flight data to 16 x 32KiB even if the tab is suspended.
	pending := make(chan struct{}, 16)
	go func() {
		defer cancel()
		defer conn.Close()
		for {
			kind, data, err := ws.Read(ctx)
			if err != nil {
				return
			}
			if kind == websocket.MessageText && string(data) == "ack" {
				select {
				case <-pending:
					continue
				default:
					return
				}
			}
			if kind != websocket.MessageBinary || len(data) == 0 {
				return
			}
			conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
			if _, err := conn.Write(data); err != nil {
				return
			}
		}
	}()
	write := func(data []byte) bool {
		deadline, stop := context.WithTimeout(ctx, 60*time.Second)
		defer stop()
		select {
		case pending <- struct{}{}:
		case <-deadline.Done():
			return false
		}
		return ws.Write(deadline, websocket.MessageBinary, data) == nil
	}
	if !write(banner) {
		return
	}
	buf := make([]byte, 32*1024)
	for {
		conn.SetReadDeadline(time.Now().Add(3 * time.Minute))
		n, err := r.Read(buf)
		if n > 0 && !write(buf[:n]) {
			return
		}
		if err == io.EOF {
			// The bounded close handshake follows the final data frame. SSH,
			// not the relay, decides whether the shell ended normally.
			ws.Close(websocket.StatusNormalClosure, "eof")
			return
		}
		if err != nil {
			return
		}
	}
}
