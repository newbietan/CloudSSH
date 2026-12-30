package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
)

const unit = "cloudssh-local.service"

func unitDir() (string, error) {
	d, err := os.UserConfigDir()
	return filepath.Join(d, "systemd", "user"), err
}

func systemctl(args ...string) error {
	cmd := exec.Command("systemctl", append([]string{"--user"}, args...)...)
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func enable(dir string) error {
	if os.Getuid() == 0 {
		return errors.New("install as your desktop user, not root")
	}
	d, err := unitDir()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(d, 0700); err != nil {
		return err
	}
	if err = save(d, unit, []byte(`[Unit]
Description=CloudSSH Local (user loopback only)

[Service]
ExecStart="%h/.cloudssh-local/cloudssh-local" serve
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
UMask=0077

[Install]
WantedBy=default.target
`)); err != nil {
		return err
	}
	if err = systemctl("daemon-reload"); err != nil {
		return err
	}
	return systemctl("enable", "--now", unit)
}

func disable(dir string) error {
	d, err := unitDir()
	if err != nil {
		return err
	}
	path := filepath.Join(d, unit)
	if _, err = os.Lstat(path); os.IsNotExist(err) {
		return nil
	}
	if err = systemctl("disable", "--now", unit); err != nil {
		return err
	}
	if err = os.Remove(path); err != nil {
		return err
	}
	return systemctl("daemon-reload")
}
func start(dir string) error { return systemctl("start", unit) }
