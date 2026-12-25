package guardianhub

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/net/idna"
)

var providerIDNA = idna.New(
	idna.MapForLookup(), idna.Transitional(false), idna.StrictDomainName(false), idna.VerifyDNSLength(false),
)

// Provider identity is the actual models URL. Keep URL normalization the same
// for credential bindings and outbound requests, including existing profiles.
func providerURL(raw string, allowLoopbackHTTP bool, segments ...string) (*url.URL, error) {
	if raw != strings.TrimSpace(raw) || strings.ContainsRune(raw, '\\') || strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return nil, errors.New("invalid provider endpoint")
	}
	scheme, rest, ok := strings.Cut(raw, ":")
	scheme = strings.ToLower(scheme)
	if !ok || (scheme != "https" && scheme != "http") {
		return nil, errors.New("provider endpoint requires HTTPS; literal loopback HTTP needs explicit opt-in")
	}
	u, err := url.Parse(scheme + "://" + strings.TrimLeft(rest, "/"))
	if err != nil {
		return nil, errors.New("invalid provider endpoint URL")
	}
	if u.Hostname() == "" || u.User != nil {
		return nil, errors.New("provider endpoint must have a host and no userinfo")
	}
	if u.ForceQuery || u.RawQuery != "" || strings.Contains(raw, "#") {
		return nil, errors.New("provider endpoint must not contain query or fragment")
	}
	host, ip, err := providerHost(u.Hostname(), strings.HasPrefix(u.Host, "["))
	if err != nil {
		return nil, err
	}
	if scheme == "http" && !(allowLoopbackHTTP && ip.IsLoopback() && !ip.Is4In6()) {
		return nil, errors.New("provider endpoint requires HTTPS; literal loopback HTTP needs explicit opt-in")
	}
	port := u.Port()
	if port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil || number == 0 {
			return nil, errors.New("provider endpoint needs a valid port")
		}
		if scheme == "https" && number == 443 || scheme == "http" && number == 80 {
			port = ""
		} else {
			port = strconv.FormatUint(number, 10)
		}
	}
	switch {
	case port != "":
		u.Host = net.JoinHostPort(host, port)
	case ip.Is6():
		u.Host = "[" + host + "]"
	default:
		u.Host = host
	}
	escaped := providerPath(u.EscapedPath())
	if len(segments) != 0 {
		escaped = strings.TrimSuffix(escaped, "/")
		for _, segment := range segments {
			escaped += "/" + url.PathEscape(segment)
		}
	}
	u.Path, err = url.PathUnescape(escaped)
	if err != nil {
		return nil, errors.New("invalid provider endpoint path")
	}
	u.RawPath = escaped
	return u, nil
}

func providerIdentity(raw string, allowLoopbackHTTP bool) (string, error) {
	u, err := providerURL(raw, allowLoopbackHTTP, "models")
	if err != nil {
		return "", err
	}
	return u.String(), nil
}

func providerHost(host string, bracketed bool) (string, netip.Addr, error) {
	invalid := errors.New("invalid provider endpoint host")
	if bracketed {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is6() || ip.Zone() != "" {
			return "", netip.Addr{}, invalid
		}
		if ip.Is4In6() {
			b := ip.As16()
			return fmt.Sprintf("::ffff:%x:%x", binary.BigEndian.Uint16(b[12:14]), binary.BigEndian.Uint16(b[14:16])), ip, nil
		}
		return ip.String(), ip, nil
	}
	host, err := providerIDNA.ToASCII(host)
	if err != nil || host == "" || strings.ContainsAny(host, " \x00#%/:<>?@[\\]^|") {
		return "", netip.Addr{}, invalid
	}
	host = strings.ToLower(host)
	if ip, numeric := parseProviderIPv4(host); numeric {
		if !ip.IsValid() {
			return "", netip.Addr{}, invalid
		}
		return ip.String(), ip, nil
	}
	return host, netip.Addr{}, nil
}

// URL IPv4 addresses can use abbreviated components. Normalize numeric
// hosts before any allow-plaintext policy or credential endpoint comparison.
func parseProviderIPv4(host string) (netip.Addr, bool) {
	parts := strings.Split(strings.TrimSuffix(host, "."), ".")
	lastText := parts[len(parts)-1]
	last, isNumber := ipv4Number(lastText)
	if !isNumber {
		if lastText == "" || strings.IndexFunc(lastText, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
			return netip.Addr{}, false
		}
		return netip.Addr{}, true
	}
	if len(parts) > 4 || last >= (uint64(1)<<(8*(5-len(parts)))) {
		return netip.Addr{}, true
	}
	addr := uint32(last)
	for i := 0; i+1 < len(parts); i++ {
		part, ok := ipv4Number(parts[i])
		if !ok || part > 255 {
			return netip.Addr{}, true
		}
		addr |= uint32(part) << (8 * (3 - i))
	}
	var bytes [4]byte
	binary.BigEndian.PutUint32(bytes[:], addr)
	return netip.AddrFrom4(bytes), true
}

func ipv4Number(raw string) (uint64, bool) {
	if raw == "" {
		return 0, false
	}
	base := 10
	switch {
	case strings.HasPrefix(raw, "0x"), strings.HasPrefix(raw, "0X"):
		base, raw = 16, raw[2:]
		if raw == "" {
			return 0, true
		}
	case len(raw) > 1 && raw[0] == '0':
		base, raw = 8, raw[1:]
	}
	number, err := strconv.ParseUint(raw, base, 64)
	return number, err == nil || errors.Is(err, strconv.ErrRange)
}

func providerPath(escaped string) string {
	if escaped == "" {
		return "/"
	}
	segments := strings.Split(strings.TrimPrefix(escaped, "/"), "/")
	cleaned := make([]string, 0, len(segments))
	for i, segment := range segments {
		dots := strings.ReplaceAll(strings.ToLower(segment), "%2e", ".")
		switch dots {
		case "..":
			if n := len(cleaned); n > 0 {
				cleaned = cleaned[:n-1]
			}
			fallthrough
		case ".":
			if i == len(segments)-1 {
				cleaned = append(cleaned, "")
			}
		default:
			cleaned = append(cleaned, segment)
		}
	}
	return "/" + strings.Join(cleaned, "/")
}
