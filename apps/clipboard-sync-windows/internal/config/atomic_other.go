//go:build !windows

package config

import "os"

func replaceFileAtomic(src, dst string) error {
	return os.Rename(src, dst)
}
