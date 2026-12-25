package terminalchat

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"agrippa/internal/accountapi"
	"agrippa/internal/companion"
)

type thread struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Chat     bool   `json:"chat"`
	Busy     bool   `json:"busy"`
	Revision string `json:"revision"`
}

type line struct {
	ID          string `json:"id"`
	Role        string `json:"role"`
	Text        string `json:"text"`
	State       string `json:"state"`
	TimestampMS *int64 `json:"timestampMs"`
}

type reply struct {
	Error    string   `json:"error"`
	Threads  []thread `json:"threads"`
	More     bool     `json:"more"`
	Thread   *thread  `json:"thread"`
	Messages []line   `json:"messages"`
	Before   *string  `json:"before"`
}

type reader struct {
	terminal
	api     *accountapi.Client
	token   string
	device  string
	desktop companion.DesktopKey
}

func uuid() string {
	var id [16]byte
	rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func (r reader) call(message map[string]any) (reply, error) {
	var result reply
	id := uuid()
	message["issued"] = time.Now().UnixMilli()
	data, err := json.Marshal(message)
	if err != nil {
		return result, errors.New("Invalid chat request")
	}
	defer clear(data)
	payload, key, err := r.desktop.Seal(r.device, id, data)
	if err != nil {
		return result, err
	}
	defer key.Clear()
	response, err := r.api.Companion(r.token, r.device, id, payload)
	if err != nil {
		return result, err
	}
	plain, err := key.Open(response)
	if err != nil {
		return result, err
	}
	defer clear(plain)
	if json.Unmarshal(plain, &result) != nil {
		return result, errors.New("Invalid reply")
	}
	switch result.Error {
	case "":
		return result, nil
	case "clock":
		return result, errors.New(r.text("请检查两台设备的系统时间。", "Check the time on both devices."))
	case "changed":
		return result, errors.New(r.text("会话已更新。请先刷新。", "This chat changed. Refresh before sending."))
	case "busy":
		return result, errors.New(r.text("正在处理其他请求。", "This conversation is busy."))
	case "invalid_text":
		return result, errors.New(r.text("消息过长，请分段发送。", "Message too long. Send in parts."))
	default:
		return result, errors.New(r.text("会话暂时不可用。请检查电脑。", "Unavailable. Check your computer."))
	}
}

func (r reader) choose() error {
	offset := 0
	for {
		page, err := r.call(map[string]any{"action": "list", "offset": offset})
		if err != nil {
			return err
		}
		fmt.Printf("\n%s\n  0  %s\n", r.text("对话", "Conversations"), r.text("新对话", "New chat"))
		for i, item := range page.Threads {
			status := r.text("工作会话", "work")
			if item.Busy {
				status = r.text("处理中", "busy")
			} else if item.Chat {
				status = r.text("对话", "chat")
			}
			fmt.Printf("%3d  %s  · %s\n", i+1, singleLine(item.Title), status)
		}
		if page.More {
			fmt.Println("  +  " + r.text("下一页", "Next page"))
		}
		if offset > 0 {
			fmt.Println("  -  " + r.text("上一页", "Previous page"))
		}
		value, err := r.prompt(r.text("编号 · 回车刷新 · q 退出 > ", "Number · Enter to refresh · q to quit > "))
		if err != nil {
			return err
		}
		switch value {
		case "q", "/quit":
			return nil
		case "+":
			if page.More {
				offset += len(page.Threads)
				continue
			}
		case "-":
			offset = max(0, offset-20)
			continue
		default:
			index, err := strconv.Atoi(value)
			if err == nil && index >= 0 && index <= len(page.Threads) {
				var current *thread
				if index > 0 {
					current = &page.Threads[index-1]
				}
				list, err := r.talk(current)
				if err != nil || !list {
					return err
				}
			}
		}
		offset = 0
	}
}

func (r reader) showHistory(history []line, before *string, current *thread) {
	if before != nil {
		fmt.Println(r.text("… 输入 /older 查看更早内容", "… /older for earlier messages"))
	}
	for _, message := range history {
		var name string
		switch message.Role {
		case "user":
			name = r.text("你", "You")
		case "assistant":
			name = "Agrippa"
		default:
			continue
		}
		if display := localTime(message.TimestampMS); display != "" {
			name += " · " + safe(display)
		}
		fmt.Printf("\n%s\n%s\n", name, safe(message.Text))
		if message.State == "interrupted" {
			fmt.Println(r.text("[已中断]", "[interrupted]"))
		}
	}
	if !current.Chat {
		fmt.Println("\n" + r.text(
			"发送会另开纯文本对话，带入最近最多 20 轮，长消息会节选。原会话不变。",
			"Sending continues in a new text chat with up to 20 recent turns. Long messages may be excerpted. The original stays unchanged."))
	}
}

func (r reader) send(current *thread, text string) (*thread, bool, error) {
	request := map[string]any{"action": "send", "messageID": uuid(), "text": text}
	if current != nil {
		request["session"] = current.ID
		request["revision"] = current.Revision
		if !current.Chat {
			request["action"] = "continue"
		}
	}
	for {
		answer, err := r.call(request)
		if err == nil {
			if answer.Thread == nil {
				return nil, false, errors.New("Check the conversation list for confirmation")
			}
			if !answer.Thread.Chat {
				return nil, false, errors.New("Unexpected receipt")
			}
			return answer.Thread, true, nil
		}
		fmt.Println(err)
		retry, err := r.prompt(r.text("r 使用同一编号重试，回车返回列表 > ", "r to retry with the same ID, Enter for list > "))
		if err != nil || retry != "r" {
			return nil, false, err
		}
	}
}

func (r reader) talk(current *thread) (bool, error) {
	var before *string
	var history []line
	load := current != nil
	older := false
	waiting := 0
	fmt.Println(r.text(
		"/list 返回列表 · /older 读更早的消息 · /quit 退出 · 回车刷新",
		"/list conversations · /older previous messages · /quit exit · Enter refresh"))
	for {
		if load && current != nil {
			request := map[string]any{"action": "read", "session": current.ID}
			if older {
				request["before"] = before
				request["revision"] = current.Revision
			}
			page, err := r.call(request)
			if err != nil {
				return false, err
			}
			if page.Thread == nil {
				return false, errors.New("Missing thread")
			}
			if page.Thread.ID != current.ID || older && page.Thread.Revision != current.Revision {
				return false, errors.New("Conversation changed")
			}
			if older {
				history = joinOlder(history, page.Messages)
			} else {
				history = page.Messages
			}
			before, current = page.Before, page.Thread
			load, older = false, false
			if current.Busy && waiting > 0 {
				waiting--
				time.Sleep(1800 * time.Millisecond)
				load = true
				continue
			}
			waiting = 0
			r.showHistory(history, before, current)
		}
		busy := current != nil && current.Busy
		label := "\n> "
		if busy {
			label = r.text("处理中，回车刷新 > ", "Working, Enter to refresh > ")
		}
		value, err := r.prompt(label)
		if err != nil {
			return false, err
		}
		switch value {
		case "/quit":
			return false, nil
		case "/list":
			return true, nil
		case "/older":
			if before == nil {
				fmt.Println(r.text("已是最早内容", "Start of history"))
			} else {
				load, older = true, true
			}
			continue
		case "":
			load = current != nil
			continue
		}
		if busy {
			fmt.Println(r.text("未发送，请刷新后再试。", "Not sent. Refresh first."))
			continue
		}
		if len(value) > 16_384 {
			fmt.Println(r.text("消息过长。", "Message too long."))
			continue
		}
		accepted, sent, err := r.send(current, value)
		if err != nil || !sent {
			return !sent, err
		}
		current, waiting, load = accepted, 55, true
		fmt.Println(r.text("已送达，正在等待回复…", "Delivered. Waiting for a reply…"))
	}
}

func joinOlder(history, older []line) []line {
	if len(history) != 0 && len(older) != 0 {
		tail := &older[len(older)-1]
		head := history[0]
		if tail.ID == head.ID && tail.Role == head.Role {
			tail.Text += head.Text
			if tail.TimestampMS == nil {
				tail.TimestampMS = head.TimestampMS
			}
			history = history[1:]
		}
	}
	return append(older, history...)
}

func (t terminal) connect(api *accountapi.Client, token string) error {
	type candidate struct {
		device accountapi.Device
		key    companion.DesktopKey
	}
	autoOpen := true
	for {
		list, err := api.Devices(token)
		if err != nil {
			return err
		}
		var devices []candidate
		for _, item := range list {
			if item.Online && item.ChatAvailable {
				if key, err := companion.ParseDesktopKey(item.ChatPublicKey); err == nil {
					devices = append(devices, candidate{item, key})
				}
			}
		}
		index := 1
		if !autoOpen || len(devices) != 1 {
			if len(devices) == 0 {
				fmt.Println(t.text(
					"暂无可用电脑。请在电脑上登录同一账号，并在「设置 → 连接」中检查共享。",
					"No desktops available. Sign in on your computer with the same account and check sharing in Settings → Connection."))
			}
			for i, item := range devices {
				fmt.Printf("  %d  %s\n", i+1, singleLine(item.device.Name))
			}
			choice, err := t.prompt(t.text("设备编号 · 回车刷新 · q 退出 > ", "Device number · Enter refresh · q quit > "))
			if err != nil || choice == "q" {
				return err
			}
			if choice == "" {
				autoOpen = true
				continue
			}
			index, err = strconv.Atoi(choice)
			if err != nil || index < 1 || index > len(devices) {
				continue
			}
		}
		item := devices[index-1]
		fmt.Println("\n" + singleLine(item.device.Name))
		chat := reader{terminal: t, api: api, token: token, device: item.device.ID, desktop: item.key}
		if err := chat.choose(); err == nil {
			return nil
		} else {
			fmt.Println(err)
		}
		autoOpen = false
		fmt.Println(t.text("请检查电脑是否在线并允许共享。", "Check that your computer is online and sharing."))
	}
}
