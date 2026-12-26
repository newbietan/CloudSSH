// CloudSSH Local runs as the current desktop user. Installing the login item
// can optionally trust a site for public SSH without binding LAN access.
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
	src, err := os.Open(path)
	if err != nil {
		return err
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return err
	}
	if dst, err := os.Lstat(executable(dir)); err == nil && os.SameFile(info, dst) {
		return nil
	}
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

func run(cmd, site string) error {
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
	if cmd == "uninstall" && os.IsNotExist(err) {
		return disable(dir)
	}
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
		// An upgrade must not revive obsolete pairing codes or a former site binding.
		for _, name := range []string{"site", "pair", "browser"} {
			if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		if err := enable(dir); err != nil {
			_ = disable(dir)
			return err
		}
		for i := 0; i < 80; i++ {
			if running(dir) {
				// A failed startup must not leave new public routing permissions behind.
				if site != "" {
					if err := registerRouteSite(dir, site); err != nil {
						return err
					}
				}
				fmt.Println("CloudSSH Local is running. Starts at login for this user.")
				return nil
			}
			time.Sleep(100 * time.Millisecond)
		}
		_ = disable(dir)
		_ = stopServer(dir)
		return fmt.Errorf("startup failed; check your login service and port %s", address)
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
		for _, name := range []string{"running", "control", "pair", "browser", "site", legacyRouteFile, routeSitesFile, filepath.Base(executable(dir))} {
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
	var site string
	if len(os.Args) == 3 && os.Args[1] == "install" {
		site = os.Args[2]
		if !validRouteSite(site) {
			fmt.Fprintln(os.Stderr, "expected a canonical HTTPS origin")
			os.Exit(1)
		}
	} else if len(os.Args) != 2 {
		fmt.Println("CloudSSH Local | install [https://host[:port]] | status | uninstall")
		return
	}
	if err := run(os.Args[1], site); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
