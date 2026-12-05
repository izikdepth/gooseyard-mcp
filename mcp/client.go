package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"
)

// Client owns a stdio connection to the Gooseyard Gno MCP server.
type Client struct {
	session *sdkmcp.ClientSession
}

// ResolveGnomcpBinary resolves the Node entrypoint used for the read-only MCP server.
func ResolveGnomcpBinary() (string, error) {
	if configured := os.Getenv("GNOMCP_BINARY"); configured != "" {
		if _, err := os.Stat(configured); err != nil {
			return "", fmt.Errorf("GNOMCP_BINARY: %w", err)
		}
		return configured, nil
	}

	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for dir := cwd; ; dir = filepath.Dir(dir) {
		candidate := filepath.Join(dir, "dist", "src", "index.js")
		if _, err := os.Stat(candidate); err == nil {
			return candidate, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
	}
	return "", errors.New("Gno MCP entrypoint not found: run npm run build in the repository root")
}

// Connect starts the Gooseyard MCP server with Node and establishes a stdio session.
func Connect(ctx context.Context, binaryPath string) (*Client, error) {
	if binaryPath == "" {
		return nil, errors.New("MCP entrypoint is required")
	}
	cmd := exec.Command("node", binaryPath)
	cmd.Env = os.Environ()
	cmd.Stderr = os.Stderr

	implementation := &sdkmcp.Implementation{Name: "gooseyard-go-client", Version: "1.0.0"}
	client := sdkmcp.NewClient(implementation, nil)
	session, err := client.Connect(ctx, &sdkmcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		return nil, fmt.Errorf("connect to Gno MCP: %w", err)
	}
	return &Client{session: session}, nil
}

// Close ends the MCP subprocess connection.
func (c *Client) Close() error {
	if c == nil || c.session == nil {
		return nil
	}
	return c.session.Close()
}

// Tools returns all tools advertised by the MCP server.
func (c *Client) Tools(ctx context.Context) ([]*sdkmcp.Tool, error) {
	if c == nil || c.session == nil {
		return nil, errors.New("MCP client is not connected")
	}
	var tools []*sdkmcp.Tool
	for tool, err := range c.session.Tools(ctx, nil) {
		if err != nil {
			return nil, err
		}
		tools = append(tools, tool)
	}
	return tools, nil
}

// CallTool invokes an MCP tool and returns a text representation of the result.
func (c *Client) CallTool(ctx context.Context, name string, args any) (string, error) {
	if c == nil || c.session == nil {
		return "", errors.New("MCP client is not connected")
	}
	result, err := c.session.CallTool(ctx, &sdkmcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		return "", err
	}

	var text string
	for _, content := range result.Content {
		if item, ok := content.(*sdkmcp.TextContent); ok {
			if text != "" {
				text += "\n"
			}
			text += item.Text
		}
	}
	if text == "" {
		raw, err := json.Marshal(result)
		if err != nil {
			return "", err
		}
		text = string(raw)
	}
	if result.IsError {
		return "", errors.New(text)
	}
	return text, nil
}

// FormatToolResult provides a stable string representation for Claude helpers.
func FormatToolResult(result *sdkmcp.CallToolResult) string {
	if result == nil {
		return ""
	}
	var text string
	for _, content := range result.Content {
		if item, ok := content.(*sdkmcp.TextContent); ok {
			if text != "" {
				text += "\n"
			}
			text += item.Text
		}
	}
	if text != "" {
		return text
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return ""
	}
	return string(raw)
}
