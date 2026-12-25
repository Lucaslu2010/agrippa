package terminalchat

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"unicode"

	"agrippa/internal/accountapi"
	"golang.org/x/term"
)

type terminal struct {
	chinese bool
	input   *bufio.Reader
}

func (t terminal) text(zh, en string) string {
	if t.chinese {
		return zh
	}
	return en
}

func safe(text string) string {
	return strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && (unicode.IsControl(r) || r >= '\u202a' && r <= '\u202e' || r >= '\u2066' && r <= '\u2069') {
			return -1
		}
		return r
	}, text)
}

func singleLine(text string) string { return strings.ReplaceAll(safe(text), "\n", " ") }

func (t terminal) prompt(text string) (string, error) {
	if _, err := fmt.Print(text); err != nil {
		return "", err
	}
	value, err := t.input.ReadString('\n')
	if errors.Is(err, io.EOF) {
		if value == "" {
			return "", errors.New("Input closed")
		}
	} else if err != nil {
		return "", err
	}
	return strings.TrimSpace(value), nil
}

func (t terminal) password() ([]byte, error) {
	if _, err := fmt.Print(t.text("账户密码（隐藏输入）> ", "Account password (hidden) > ")); err != nil {
		return nil, err
	}
	password, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Println()
	if err != nil {
		return nil, errors.New("Cannot read account password")
	}
	return password, nil
}

func help() {
	fmt.Println("Agrippa chat [--zh | --en] [--server HTTPS_ORIGIN]")
	fmt.Println("Read and chat with an online desktop. Sign in with the same account as your desktop. Your password is prompted privately.")
}

func Run(args []string, version string) error {
	if len(args) == 1 && (args[0] == "--version" || args[0] == "-V") {
		fmt.Println("Agrippa " + version)
		return nil
	}
	if len(args) == 0 || (args[0] != "chat" && !slices.Contains(args, "--server")) {
		return agent(args, version)
	}
	if args[0] == "chat" {
		args = args[1:]
	}
	t := terminal{chinese: strings.HasPrefix(strings.ToLower(os.Getenv("LANG")), "zh"), input: bufio.NewReader(os.Stdin)}
	origin := accountapi.DefaultOrigin
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--zh":
			t.chinese = true
		case "--en":
			t.chinese = false
		case "--server":
			i++
			if i == len(args) {
				return errors.New("Specify the server origin")
			}
			origin = args[i]
		case "-h", "--help":
			help()
			return nil
		default:
			return errors.New("See Agrippa chat --help")
		}
	}
	if !term.IsTerminal(int(os.Stdin.Fd())) || !term.IsTerminal(int(os.Stdout.Fd())) {
		return errors.New("Open Agrippa chat in an interactive terminal")
	}
	api, err := accountapi.New(origin)
	if err != nil {
		return err
	}
	fmt.Printf("Agrippa   ·   %s\n%s %s/#register\n", safe(api.Origin()), t.text("注册账户", "Sign up"), safe(api.Origin()))
	username, err := t.prompt(t.text("用户名 > ", "Username > "))
	if err != nil || username == "" {
		return err
	}
	password, err := t.password()
	if err != nil {
		return err
	}
	token, err := api.Login(username, password)
	clear(password)
	if err != nil {
		return errors.New(t.text("登录失败，请检查用户名、密码和网络。", "Sign-in failed. Check your account and network."))
	}
	defer func() {
		if api.Logout(token) != nil {
			fmt.Fprintln(os.Stderr, t.text("未能确认服务端退出。可在官网登录后退出其他会话。", "Sign-out unconfirmed. End other sessions on the website."))
		}
	}()
	return t.connect(api, token)
}
