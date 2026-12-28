# Caddy reverse proxy for https://t3wake.claudeduet.cc
# Caddy sets X-Forwarded-For, X-Forwarded-Proto, and X-Forwarded-Host by default.
# Requests to https:// are proxied as-is, with no redirect.

t3wake.claudeduet.cc {
	request_body {
		max_size 8MiB
	}

	reverse_proxy 127.0.0.1:8787 {
		# Flush MCP streams (text/event-stream) immediately.
		flush_interval -1
	}
}
