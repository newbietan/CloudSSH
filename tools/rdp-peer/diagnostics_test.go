package main

import (
	"context"
	"errors"
	"net"
	"reflect"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestProductionSTUNAllowsTheOfficialAlternatePortWithoutTURN(t *testing.T) {
	r := productionResident(identity{}, func(string) {})
	want := []webrtc.ICEServer{{URLs: []string{"stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"}}}
	if !reflect.DeepEqual(r.ice.ICEServers, want) {
		t.Fatal("production must use the fixed primary and alternate STUN ports only")
	}
}

func TestProductionDialUsesTheAuthorizedLocalPort(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan struct{})
	go func() {
		c, err := listener.Accept()
		if err == nil {
			c.Close()
			close(accepted)
		}
	}()
	r := productionResident(identity{}, func(string) {})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := r.dial(ctx, listener.Addr().(*net.TCPAddr).Port)
	if err != nil {
		t.Fatalf("dial the authorized local port: %v", err)
	}
	conn.Close()
	select {
	case <-accepted:
	case <-ctx.Done():
		t.Fatal("the loopback listener never accepted the connector dial")
	}
	if defaultRDPPort != 3389 {
		t.Fatal("an omitted port must keep the historical 3389 default")
	}
}

func TestConnectorDiagnosticsExposeOnlyFixedReasons(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{nil, "closed"},
		{context.Canceled, "closed"},
		{errors.New("cannot open local RDP"), "local_rdp_unavailable"},
		{errors.New("control connection closed"), "signaling_closed"},
		{errors.New("direct connection lost"), "ice_or_dtls_disconnected"},
		{errors.New("synthetic private network detail"), "peer_error"},
	} {
		if got := desktopEndReason(tc.err); got != tc.want {
			t.Errorf("reason = %s; expected %s", got, tc.want)
		}
	}
}
