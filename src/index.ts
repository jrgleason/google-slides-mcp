#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { google } from 'googleapis';
import { getStartupErrorMessage } from './utils/errorHandler.js';
import { setupToolHandlers } from './serverHandlers.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import open from 'open';

// Configuration paths - using same directory as Gmail MCP for credential reuse
const CONFIG_DIR = path.join(os.homedir(), '.gmail-mcp');
const OAUTH_PATH = process.env.GMAIL_OAUTH_PATH || path.join(CONFIG_DIR, 'gcp-oauth.keys.json');
const CREDENTIALS_PATH = process.env.GMAIL_CREDENTIALS_PATH || path.join(CONFIG_DIR, 'credentials.json');

let oauth2Client: any;

// Load credentials from files
async function loadCredentials() {
  try {
    // Create config directory if it doesn't exist
    if (!fs.existsSync(CONFIG_DIR)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }

    // Check for OAuth keys in current directory first, then in config directory
    const localOAuthPath = path.join(process.cwd(), 'gcp-oauth.keys.json');

    if (fs.existsSync(localOAuthPath) && !fs.existsSync(OAUTH_PATH)) {
      // If found in current directory, copy to config directory
      fs.copyFileSync(localOAuthPath, OAUTH_PATH);
      console.error('OAuth keys found in current directory, copied to global config.');
    }

    if (!fs.existsSync(OAUTH_PATH)) {
      console.error('Error: OAuth keys file not found. Please place gcp-oauth.keys.json in either:');
      console.error(`  1. Current directory: ${process.cwd()}`);
      console.error(`  2. Config directory: ${CONFIG_DIR}`);
      console.error('\nYou can download this file from Google Cloud Console.');
      process.exit(1);
    }

    const keysContent = JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8'));
    const keys = keysContent.installed || keysContent.web;

    if (!keys) {
      console.error('Error: Invalid OAuth keys file format. File should contain either "installed" or "web" credentials.');
      process.exit(1);
    }

    const callback = process.argv[2] === 'auth' && process.argv[3]
      ? process.argv[3]
      : "http://localhost:3000/oauth2callback";

    oauth2Client = new google.auth.OAuth2(
      keys.client_id,
      keys.client_secret,
      callback
    );

    if (fs.existsSync(CREDENTIALS_PATH)) {
      const credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
      oauth2Client.setCredentials(credentials);
      console.error('Loaded credentials from:', CREDENTIALS_PATH);
    } else {
      console.error('No credentials file found. Starting authentication flow...');
      await authenticate();
    }
  } catch (error) {
    console.error('Error loading credentials:', error);
    process.exit(1);
  }
}

// Authenticate and get tokens
async function authenticate() {
  const server = http.createServer();
  server.listen(3000);

  return new Promise<void>((resolve, reject) => {
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: [
        // Slides API scopes
        'https://www.googleapis.com/auth/presentations',
        'https://www.googleapis.com/auth/drive.readonly',
        // Gmail API scopes (for credential reuse with Gmail MCP)
        'https://www.googleapis.com/auth/gmail.modify',
        'https://www.googleapis.com/auth/gmail.settings.basic'
      ],
      prompt: 'consent' // Force to get refresh token
    });

    console.error('Please visit this URL to authenticate:', authUrl);
    open(authUrl);

    server.on('request', async (req, res) => {
      if (!req.url?.startsWith('/oauth2callback')) return;

      const url = new URL(req.url, 'http://localhost:3000');
      const code = url.searchParams.get('code');

      if (!code) {
        res.writeHead(400);
        res.end('No code provided');
        reject(new Error('No code provided'));
        return;
      }

      try {
        const { tokens } = await oauth2Client.getToken(code);
        oauth2Client.setCredentials(tokens);
        fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(tokens, null, 2));

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Authentication successful!</h1><p>You can close this window and return to the terminal.</p>');
        server.close();
        console.error('Credentials saved to:', CREDENTIALS_PATH);
        resolve();
      } catch (error) {
        res.writeHead(500);
        res.end('Authentication failed');
        reject(error);
      }
    });
  });
}

const initializeAndRunServer = async () => {
  try {
    // Load credentials from files
    await loadCredentials();

    const server = new Server(
      {
        name: 'google-slides-mcp',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    const slides = google.slides({
      version: 'v1',
      auth: oauth2Client,
    });

    setupToolHandlers(server, slides);

    server.onerror = (error: Error) => console.error('[MCP Server Error]', error);

    process.on('SIGINT', async () => {
      console.log('Received SIGINT, shutting down server...');
      await server.close();
      process.exit(0);
    });
    process.on('SIGTERM', async () => {
      console.log('Received SIGTERM, shutting down server...');
      await server.close();
      process.exit(0);
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('Google Slides MCP server running and connected via stdio.');
  } catch (error: unknown) {
    const errorMessage = getStartupErrorMessage(error);
    console.error('Failed to start Google Slides MCP server:', errorMessage, error);
    process.exit(1);
  }
};

void initializeAndRunServer();
