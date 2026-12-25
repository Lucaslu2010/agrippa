package central

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"unicode"

	"agrippa/internal/agrippajson"
	"agrippa/internal/agrippasignature"
	"github.com/google/uuid"
)

var standard64 = base64.StdEncoding.Strict()

func decodeStandard(value string, size int) ([]byte, bool) {
	if len(value) != standard64.EncodedLen(size) {
		return nil, false
	}
	data, err := standard64.DecodeString(value)
	return data, err == nil && len(data) == size && standard64.EncodeToString(data) == value
}

func (s *Server) devices(_ http.ResponseWriter, r *http.Request) (any, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, false)
	if err != nil {
		return nil, err
	}
	devices, err := s.readDevices(auth.account.ID)
	if err != nil {
		return nil, err
	}
	s.markOnline(auth.account.ID, devices)
	return fields{"devices": devices}, nil
}

type deviceRegistration struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Platform  string `json:"platform"`
	PublicKey string `json:"public_key"`
	Challenge string `json:"challenge"`
	Proof     string `json:"proof"`
}

func registrationBytes(owner string, d deviceRegistration) []byte {
	return agrippajson.Tuple("agrippa-register-v1", owner, d.ID, d.Name, d.Platform, d.PublicKey, d.Challenge)
}

func (s *Server) registerDevice(_ http.ResponseWriter, r *http.Request) (any, error) {
	var input deviceRegistration
	if err := decodeRequest(r, &input, false, "Invalid device registration"); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(input.ID)
	if err != nil {
		return nil, bad("Invalid device UUID")
	}
	if id.String() != input.ID {
		return nil, bad("Device UUID must be canonical")
	}
	if strings.TrimSpace(input.Name) == "" || len(input.Name) > 128 ||
		strings.TrimSpace(input.Platform) == "" || len(input.Platform) > 64 ||
		len(input.PublicKey) > 64 || len(input.Proof) > 128 || len(input.Challenge) > 64 {
		return nil, bad("Invalid device fields")
	}
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	owner := auth.account.ID
	// Consume the challenge before verifying the proof, including failed proofs.
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		return executeOne(tx, bad("Invalid or expired challenge"),
			"DELETE FROM challenges WHERE challenge=?1 AND session_digest=?2 AND account_id=?3 AND expires_at_ms>?4",
			input.Challenge, auth.digest, owner, nowMS())
	})
	if err != nil {
		return nil, err
	}
	if !agrippasignature.Verify(input.PublicKey, registrationBytes(owner, input), input.Proof) {
		return nil, invalidProof()
	}
	var registered device
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		var claimedOwner, claimedKey string
		err := tx.QueryRow("SELECT account_id,public_key FROM device_claims WHERE id=?1", input.ID).Scan(&claimedOwner, &claimedKey)
		switch {
		case err == nil:
			if claimedOwner != owner || claimedKey != input.PublicKey {
				return apiError{409, "device_unavailable", "Device ID unavailable"}
			}
		case !errors.Is(err, sql.ErrNoRows):
			return err
		}
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM devices WHERE id=?1)", input.ID).Scan(&exists); err != nil {
			return err
		}
		if exists {
			err = execute(tx, "UPDATE devices SET name=?1,platform=?2 WHERE id=?3 AND account_id=?4", input.Name, input.Platform, input.ID, owner)
		} else {
			var count int
			if err := tx.QueryRow("SELECT count(*) FROM devices WHERE account_id=?1", owner).Scan(&count); err != nil {
				return err
			}
			if count >= 32 {
				return apiError{409, "device_limit", "Device limit reached"}
			}
			if err := execute(tx, "INSERT OR IGNORE INTO device_claims(id,account_id,public_key) VALUES(?1,?2,?3)", input.ID, owner, input.PublicKey); err != nil {
				return err
			}
			err = execute(tx, "INSERT INTO devices(id,account_id,name,platform,public_key,last_seen_ms) VALUES(?1,?2,?3,?4,?5,?6)",
				input.ID, owner, input.Name, input.Platform, input.PublicKey, nowMS())
		}
		if err != nil {
			return err
		}
		registered, err = readDevice(tx, owner, input.ID)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.devicePresence(owner, &registered)
	s.presence(owner)
	return registered, nil
}

func (s *Server) deleteDevice(_ http.ResponseWriter, r *http.Request) (any, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	owner, id := auth.account.ID, r.PathValue("id")
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		return executeOne(tx, unavailable(), "DELETE FROM devices WHERE id=?1 AND account_id=?2", id, owner)
	})
	if err != nil {
		return nil, err
	}
	s.disconnect(func(deviceID string, _ *connection) bool { return deviceID == id })
	s.presence(owner)
	return nil, nil
}

func (s *Server) renameDevice(_ http.ResponseWriter, r *http.Request) (any, error) {
	var body struct {
		Name string `json:"name"`
	}
	if err := decodeRequest(r, &body, true, "Invalid device name"); err != nil {
		return nil, err
	}
	name := strings.TrimSpace(body.Name)
	if name == "" || len(name) > 128 || strings.ContainsFunc(name, unicode.IsControl) {
		return nil, bad("Invalid device name")
	}
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		return executeOne(tx, unavailable(), "UPDATE devices SET name=?1 WHERE id=?2 AND account_id=?3", name, r.PathValue("id"), auth.account.ID)
	})
	if err != nil {
		return nil, err
	}
	s.presence(auth.account.ID)
	return nil, nil
}

func invalidProof() error { return apiError{403, "invalid_proof", "Invalid device proof"} }
