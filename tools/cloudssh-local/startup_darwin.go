package main

import (
	"errors"
	"fmt"
	"html"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
)

const label = "io.github.newbietan.cloudssh-local"

func domain() string           { return "gui/" + strconv.Itoa(os.Getuid()) }
func agents(dir string) string { return filepath.Join(filepath.Dir(dir), "Library", "LaunchAgents") }
func launchctl(args ...string) error {
	c := exec.Command("/bin/launchctl", args...)
	c.Stderr = os.Stderr
	return c.Run()
}
func enable(dir string) error {
	if os.Getuid() == 0 {
		return errors.New("install as your desktop user, not root")
	}
	d := agents(dir)
	if err := os.MkdirAll(d, 0700); err != nil {
		return err
	}
	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>%s</string>
<key>ProgramArguments</key><array><string>%s</string><string>serve</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
</dict></plist>
`, label, html.EscapeString(executable(dir)))
	if err := save(d, label+".plist", []byte(plist)); err != nil {
		return err
	}
	return start(dir)
}
func start(dir string) error {
	return launchctl("bootstrap", domain(), filepath.Join(agents(dir), label+".plist"))
}

func disable(dir string) error {
	path := filepath.Join(agents(dir), label+".plist")
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return nil
	}
	service := domain() + "/" + label
	if exec.Command("/bin/launchctl", "print", service).Run() == nil {
		if err := launchctl("bootout", service); err != nil {
			return err
		}
	}
	return os.Remove(path)
}
