package agrippajson

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"
)

var errInvalidJSON = errors.New("invalid JSON fields")

// Marshal matches serde_json's UTF-8 string representation for signed fields.
func Marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	encoded := bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
	if !bytes.Contains(encoded, []byte(`\u202`)) {
		return encoded, nil
	}
	out := make([]byte, 0, len(encoded))
	for i := 0; i < len(encoded); i++ {
		if encoded[i] != '\\' || i+1 == len(encoded) {
			out = append(out, encoded[i])
			continue
		}
		if i+6 <= len(encoded) && (string(encoded[i:i+6]) == `\u2028` || string(encoded[i:i+6]) == `\u2029`) {
			out = append(out, 0xe2, 0x80, 0xa8+encoded[i+5]-'8')
			i += 5
			continue
		}
		out = append(out, encoded[i], encoded[i+1])
		i++
	}
	return out, nil
}

// JSON object maps are encoded with sorted keys. Normalize JSON numbers as the
// Rust serde_json decoder does before it verifies the signature.
func CanonicalPayload(raw json.RawMessage) (json.RawMessage, error) {
	if !utf8.Valid(raw) {
		return nil, errInvalidJSON
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var value any
	if err := d.Decode(&value); err != nil {
		return nil, errInvalidJSON
	}
	if d.Decode(new(any)) != io.EOF {
		return nil, errInvalidJSON
	}
	value, err := canonicalValue(value)
	if err != nil {
		return nil, err
	}
	return Marshal(value)
}

func canonicalValue(value any) (any, error) {
	switch value := value.(type) {
	case map[string]any:
		for k, v := range value {
			normalized, err := canonicalValue(v)
			if err != nil {
				return nil, err
			}
			value[k] = normalized
		}
	case []any:
		for i, v := range value {
			normalized, err := canonicalValue(v)
			if err != nil {
				return nil, err
			}
			value[i] = normalized
		}
	case json.Number:
		literal := string(value)
		if !strings.ContainsAny(literal, ".eE") && literal != "-0" {
			if _, err := strconv.ParseInt(literal, 10, 64); err == nil {
				return value, nil
			}
			if _, err := strconv.ParseUint(literal, 10, 64); err == nil {
				return value, nil
			}
		}
		n, err := rustJSONFloat(literal)
		if err != nil {
			return nil, errInvalidJSON
		}
		scientific := strconv.FormatFloat(n, 'e', -1, 64)
		mantissa, exp, _ := strings.Cut(scientific, "e")
		e, err := strconv.Atoi(exp)
		if err != nil {
			return nil, errInvalidJSON
		}
		if e >= -5 && e < 16 {
			fixed := strconv.FormatFloat(n, 'f', -1, 64)
			if !strings.ContainsRune(fixed, '.') {
				fixed += ".0"
			}
			return json.Number(fixed), nil
		}
		if e >= 0 {
			return json.Number(mantissa + "e+" + strconv.Itoa(e)), nil
		}
		return json.Number(mantissa + "e" + strconv.Itoa(e)), nil
	}
	return value, nil
}

var decimalPowers = func() [309]float64 {
	var powers [309]float64
	for i := range powers {
		powers[i], _ = strconv.ParseFloat("1e"+strconv.Itoa(i), 64)
	}
	return powers
}()

// serde_json's default reader accumulates a u64 significand before converting
// to float. The rounding order is part of the bytes signed by existing peers.
func rustJSONFloat(literal string) (float64, error) {
	negative := strings.HasPrefix(literal, "-")
	literal = strings.TrimPrefix(literal, "-")
	var significand uint64
	var decimal, overflow bool
	var exponent int
	for i, c := range []byte(literal) {
		if c == '.' {
			decimal = true
			continue
		}
		if c == 'e' || c == 'E' {
			value, err := strconv.ParseInt(literal[i+1:], 10, 32)
			if err != nil {
				if significand != 0 && !strings.HasPrefix(literal[i+1:], "-") {
					return 0, errInvalidJSON
				}
				significand = 0
			} else {
				exponent += int(value)
			}
			break
		}
		digit := uint64(c - '0')
		if overflow || significand > (math.MaxUint64-digit)/10 {
			overflow = true
			if !decimal {
				exponent++
			}
			continue
		}
		significand = significand*10 + digit
		if decimal {
			exponent--
		}
	}
	n := float64(significand)
	if n != 0 {
		if exponent >= len(decimalPowers) {
			return 0, errInvalidJSON
		}
		for exponent <= -len(decimalPowers) && n != 0 {
			n /= decimalPowers[len(decimalPowers)-1]
			exponent += len(decimalPowers) - 1
		}
		if n != 0 {
			if exponent < 0 {
				n /= decimalPowers[-exponent]
			} else {
				n *= decimalPowers[exponent]
				if math.IsInf(n, 0) {
					return 0, errInvalidJSON
				}
			}
		}
	}
	if negative {
		n = -n
	}
	return n, nil
}

func Tuple(items ...any) []byte {
	data, _ := Marshal(items)
	return data
}
