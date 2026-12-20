// CloudSSH Local runs as the current desktop user. Installation and browser
// pairing are explicit, separate from serving; visiting a web page cannot install it.
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const program = "cloudssh-local"

func executable(dir string) string {
	name := program
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(dir, name)
}

func save(dir, name string, data []byte) error {
	file, err := os.CreateTemp(dir, ".new-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), filepath.Join(dir, name))
}

func copyProgram(dir string) error {
	path, err := os.Executable()
	if err != nil {
		return err
	}
	if path == executable(dir) {
		return nil
	}
	src, err := os.Open(path)
	if err != nil {
		return err
	}
	defer src.Close()
	f, err := os.CreateTemp(dir, ".install-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = io.Copy(f, src)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := os.Chmod(f.Name(), 0700); err != nil {
		return err
	}
	return os.Rename(f.Name(), executable(dir))
}

var direct = &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func controlProof(key, nonce []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(nonce)
	return mac.Sum(nil)
}

func running(dir string) bool {
	key, err := os.ReadFile(filepath.Join(dir, "running"))
	if err != nil || !matches(dir, "control", string(key)) {
		return false
	}
	challenge := secret()
	resp, err := direct.Post(origin+"/status", "application/octet-stream", strings.NewReader(challenge))
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	reply, err := io.ReadAll(io.LimitReader(resp.Body, 33))
	return err == nil && resp.StatusCode == 200 && hmac.Equal(reply, controlProof(key, []byte(challenge)))
}

func stopServer(dir string) error {
	if !running(dir) {
		return nil
	}
	key, err := os.ReadFile(filepath.Join(dir, "running"))
	if err != nil {
		return err
	}
	resp, err := direct.Post(origin+"/stop", "application/octet-stream", strings.NewReader(string(key)))
	if err == nil {
		resp.Body.Close()
	}
	for i := 0; i < 50; i++ {
		time.Sleep(100 * time.Millisecond)
		if !running(dir) {
			return nil
		}
	}
	return errors.New("cannot stop CloudSSH Local; close the previous process and retry")
}

func pair(dir string) error {
	if !running(dir) {
		return errors.New("local service not running; run install first")
	}
	code := secret()
	if err := save(dir, "pair", digest(code)); err != nil {
		return err
	}
	if site, err := os.ReadFile(filepath.Join(dir, "site")); err == nil && validSite(string(site)) {
		fmt.Printf("Authorized CloudSSH site: %s. Select Local Devices there, or open %s/ for standalone use.\n", site, origin)
	} else {
		fmt.Printf("Open %s/ in your browser.\n", origin)
	}
	fmt.Printf("One-time pairing code (5 minutes, replaces the previous browser):\n%s\nKeep this private. To remove: %s uninstall\n", code, program)
	return nil
}

func run(cmd, site string) error {
	if site != "" && (cmd != "install" || !validSite(site)) {
		return errors.New("expected a single HTTPS site origin without a path")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	dir := filepath.Join(home, ".cloudssh-local")
	if cmd == "install" {
		if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return err
		}
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) {
		return errors.New("expected private, non-symlink ~/.cloudssh-local directory")
	}
	switch cmd {
	case "install":
		if err := disable(dir); err != nil {
			return err
		}
		if err := stopServer(dir); err != nil {
			return err
		}
		if err := copyProgram(dir); err != nil {
			return err
		}
		if err := save(dir, "site", []byte(site)); err != nil {
			return err
		}
		if err := enable(dir); err != nil {
			_ = disable(dir)
			return err
		}
		for i := 0; i < 80; i++ {
			if running(dir) {
				fmt.Println("Installed for this user; starts at login.")
				return pair(dir)
			}
			time.Sleep(100 * time.Millisecond)
		}
		_ = disable(dir)
		return fmt.Errorf("startup failed; check your login service and port %s", address)
	case "pair":
		return pair(dir)
	case "status":
		if !running(dir) {
			return errors.New("CloudSSH Local not running")
		}
		fmt.Println("CloudSSH Local running:", origin)
		return nil
	case "uninstall":
		if err := disable(dir); err != nil {
			return err
		}
		if err := stopServer(dir); err != nil {
			return err
		}
		for _, name := range []string{"running", "control", "pair", "browser", "site", filepath.Base(executable(dir))} {
			if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		if err := os.Remove(dir); err != nil && !os.IsNotExist(err) {
			return err
		}
		fmt.Println("Removed CloudSSH Local and login item. Clear browser site data at", origin)
		return nil
	case "serve":
		return serve(dir)
	case "start":
		return start(dir)
	}
	return errors.New("unknown command")
}

func main() {
	site := ""
	if len(os.Args) == 3 && os.Args[1] == "install" {
		site = os.Args[2]
	} else if len(os.Args) != 2 || !strings.Contains(" install pair status uninstall serve start ", " "+os.Args[1]+" ") {
		fmt.Println("CloudSSH Local | install [https://site] (enable at login) | status | pair (replace browser) | uninstall")
		return
	}
	if err := run(os.Args[1], site); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
