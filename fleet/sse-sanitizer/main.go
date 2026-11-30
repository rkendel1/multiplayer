// sse-sanitizer is a tiny loopback proxy that fx (v0.0.18) needs inside an
// unkernel guest. fx's OpenAI chat-completions stream parser rejects the
// usage-only SSE event xAI sends when stream_options.include_usage is true
// (choices: []), and reports InvalidChunk before any tool call. This proxy
// reassembles events and drops that usage-only event. Everything else is
// forwarded unchanged. It never logs request bodies or Authorization headers.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:8766", "loopback address")
	upstream := flag.String("upstream", "https://api.x.ai", "API origin, no path")
	flag.Parse()

	client := &http.Client{Timeout: 0}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		body, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
		if err != nil {
			http.Error(w, "read", http.StatusBadRequest)
			return
		}
		up, err := http.NewRequestWithContext(r.Context(), r.Method, strings.TrimRight(*upstream, "/")+r.URL.RequestURI(), bytes.NewReader(body))
		if err != nil {
			http.Error(w, "request", http.StatusBadGateway)
			return
		}
		if ct := r.Header.Get("Content-Type"); ct != "" {
			up.Header.Set("Content-Type", ct)
		}
		if auth := r.Header.Get("Authorization"); auth != "" {
			up.Header.Set("Authorization", auth)
		}
		up.Header.Set("Accept", "text/event-stream")
		resp, err := client.Do(up)
		if err != nil {
			http.Error(w, "upstream", http.StatusBadGateway)
			log.Printf("upstream error path=%s", r.URL.Path)
			return
		}
		defer resp.Body.Close()
		ctype := resp.Header.Get("Content-Type")
		if !strings.Contains(ctype, "text/event-stream") {
			for k, vs := range resp.Header {
				for _, v := range vs {
					w.Header().Add(k, v)
				}
			}
			w.WriteHeader(resp.StatusCode)
			io.Copy(w, resp.Body)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(resp.StatusCode)
		flusher, _ := w.(http.Flusher)
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 0, 64*1024), 4<<20)
		var event []string
		flush := func() {
			if len(event) == 0 {
				return
			}
			data := sseData(event)
			if dropUsageOnly(data) {
				event = nil
				return
			}
			for _, line := range event {
				io.WriteString(w, line)
				io.WriteString(w, "\n")
			}
			io.WriteString(w, "\n")
			if flusher != nil {
				flusher.Flush()
			}
			event = nil
		}
		for sc.Scan() {
			line := sc.Text()
			if line == "" {
				flush()
				continue
			}
			event = append(event, line)
		}
		flush()
	})

	srv := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 30 * time.Second}
	log.Printf("listening %s -> %s", *listen, *upstream)
	log.Fatal(srv.ListenAndServe())
}

func sseData(lines []string) string {
	var b strings.Builder
	for _, line := range lines {
		if strings.HasPrefix(line, "data:") {
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	return b.String()
}

func dropUsageOnly(data string) bool {
	if data == "" || data == "[DONE]" {
		return false
	}
	var chunk struct {
		Choices []json.RawMessage `json:"choices"`
		Usage   json.RawMessage   `json:"usage"`
	}
	if err := json.Unmarshal([]byte(data), &chunk); err != nil {
		return false
	}
	if chunk.Usage == nil || len(chunk.Choices) != 0 {
		return false
	}
	var usage struct {
		PromptTokens     int `json:"prompt_tokens"`
		CompletionTokens int `json:"completion_tokens"`
		TotalTokens      int `json:"total_tokens"`
	}
	_ = json.Unmarshal(chunk.Usage, &usage)
	log.Printf("dropped usage-only chunk prompt=%d completion=%d total=%d", usage.PromptTokens, usage.CompletionTokens, usage.TotalTokens)
	return true
}
