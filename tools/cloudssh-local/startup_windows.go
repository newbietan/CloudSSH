package main

import (
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const loginKey = `Software\Microsoft\Windows\CurrentVersion\Run`
const name = "CloudSSH Local"

func enable(dir string) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, loginKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if err = k.SetStringValue(name, syscall.EscapeArg(executable(dir))+" start"); err != nil {
		return err
	}
	return start(dir)
}
func start(dir string) error {
	c := exec.Command(executable(dir), "serve")
	c.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	if err := c.Start(); err != nil {
		return err
	}
	return c.Process.Release()
}
func disable(dir string) error {
	k, err := registry.OpenKey(registry.CURRENT_USER, loginKey, registry.SET_VALUE)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer k.Close()
	err = k.DeleteValue(name)
	if err == registry.ErrNotExist {
		return nil
	}
	return err
}
