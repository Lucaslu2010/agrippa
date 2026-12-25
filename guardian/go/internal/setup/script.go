package setup

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

const maxScriptBytes = 4 << 20

var (
	shaPattern   = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
	ownerPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}$`)
	refPattern   = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._/-]{0,255}$`)
)

type Pin struct{ Commit, Branch string }

func (pin Pin) flags() []string {
	var flags []string
	if pin.Commit != "" {
		flags = append(flags, "-Commit", pin.Commit)
	}
	if pin.Branch != "" {
		flags = append(flags, "-Branch", pin.Branch)
	}
	return flags
}

func validRef(ref string) bool {
	return refPattern.MatchString(ref) && !strings.Contains(ref, "..") &&
		!strings.Contains(ref, "//") && !strings.HasSuffix(ref, "/")
}

func resolveInstallScript(ctx context.Context, home string, pin Pin, log func(string)) (string, error) {
	filename := "install.sh"
	if runtime.GOOS == "windows" {
		filename = "install.ps1"
	}
	if root := os.Getenv("AGRIPPA_SETUP_DEV_REPO_ROOT"); root != "" {
		if candidate, err := filepath.Abs(filepath.Join(root, "scripts", filename)); err == nil {
			if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
				log("Using install script from the development checkout")
				return candidate, nil
			}
		}
	}
	ref, immutable := pin.Branch, false
	if pin.Commit != "" {
		if !shaPattern.MatchString(pin.Commit) {
			return "", errors.New("invalid installer commit pin")
		}
		ref, immutable = pin.Commit, true
	}
	if !validRef(ref) {
		return "", errors.New("a valid install script commit or branch pin is required")
	}
	owner := os.Getenv("AGRIPPA_RUNTIME_OWNER")
	if !ownerPattern.MatchString(owner) {
		return "", errors.New("set AGRIPPA_RUNTIME_OWNER to the GitHub owner of your trusted runtime fork")
	}
	cacheID := sha256.Sum256([]byte(owner + "/" + ref))
	cached := filepath.Join(home, "bootstrap-cache", fmt.Sprintf("%x-%s", cacheID[:16], filename))
	info, statErr := os.Lstat(cached)
	hasCache := statErr == nil && info.Mode().IsRegular()
	if immutable && hasCache {
		log("Using cached install script for pinned commit")
		return cached, nil
	}
	remote := &url.URL{Scheme: "https", Host: "raw.githubusercontent.com", Path: "/" + owner + "/agrippa-runtime/" + ref + "/scripts/" + filename}
	if err := downloadScript(ctx, remote.String(), cached); err != nil {
		if hasCache && ctx.Err() == nil {
			log("Could not refresh the install script. Using the cached script for this runtime fork and branch")
			return cached, nil
		}
		return "", fmt.Errorf("could not refresh the install script: %w", err)
	}
	return cached, nil
}

func downloadScript(ctx context.Context, remote, destination string) error {
	client := &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, remote, nil)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("script server returned HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxScriptBytes+1))
	if err != nil {
		return err
	}
	if len(data) == 0 || len(data) > maxScriptBytes {
		return errors.New("invalid install script size")
	}
	bom := []byte{0xef, 0xbb, 0xbf}
	if runtime.GOOS == "windows" && !bytes.HasPrefix(data, bom) {
		data = append(bom, data...)
	}
	return writeAtomic(destination, 0o600, bytes.NewReader(data))
}
