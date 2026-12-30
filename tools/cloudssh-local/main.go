// CloudSSH Local runs as the current desktop user. Installing the login item
// never grants a site permission to route public SSH.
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
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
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

func removeLocalFiles(dir string, uninstall bool) error {
	// Retire obsolete pairing on upgrade, but preserve explicit local consent.
	names := []string{"site", "pair", "browser"}
	if uninstall {
		names = append(names, "running", "control", "smart-route-v1", "smart-route-v2", siteTrustFile, filepath.Base(executable(dir)))
	}
	for _, name := range names {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

func run(cmd string) error {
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
		if err := removeLocalFiles(dir, false); err != nil {
			return err
		}
		if err := enable(dir); err != nil {
			_ = disable(dir)
			return err
		}
		for i := 0; i < 80; i++ {
			if running(dir) {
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
		if err := removeLocalFiles(dir, true); err != nil {
			return err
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
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "CloudSSH Local | install | status | uninstall")
		if len(os.Args) > 2 {
			os.Exit(1)
		}
		return
	}
	if err := run(os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
