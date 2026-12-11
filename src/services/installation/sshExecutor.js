const { Client } = require('ssh2');
const { exec } = require('child_process');
const { decrypt } = require('../../utils/crypto');

/**
 * Execute command on SSH remote server or local host
 */
function executeSSHCommand(server, command) {
  return new Promise((resolve) => {
    if (server.is_local === 1) {
      exec(command, { timeout: 300000 }, (error, stdout, stderr) => {
        if (error) {
          return resolve({ success: false, stdout, stderr: stderr.trim() || error.message });
        }
        resolve({ success: true, stdout, stderr });
      });
    } else {
      const conn = new Client();
      let isHandled = false;

      const timeout = setTimeout(() => {
        if (!isHandled) {
          isHandled = true;
          conn.end();
          resolve({ success: false, stdout: '', stderr: 'Koneksi SSH ke server waktu habis (timeout 5 menit)' });
        }
      }, 300000);

      const sshConfig = {
        host: server.host,
        port: server.port || 22,
        username: server.username || 'pod',
        readyTimeout: 15000
      };

      if (server.auth_type === 'key' && server.private_key) {
        sshConfig.privateKey = decrypt(server.private_key);
      } else {
        sshConfig.password = decrypt(server.password);
      }

      conn.on('ready', () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            clearTimeout(timeout);
            conn.end();
            return resolve({ success: false, stdout: '', stderr: err.message });
          }

          let stdout = '';
          let stderr = '';

          stream.on('data', (data) => {
            stdout += data.toString();
          });
          stream.stderr.on('data', (data) => {
            stderr += data.toString();
          });

          stream.on('close', (code) => {
            clearTimeout(timeout);
            conn.end();
            resolve({
              success: code === 0,
              stdout,
              stderr,
              code
            });
          });
        });
      });

      conn.on('error', (err) => {
        if (!isHandled) {
          isHandled = true;
          clearTimeout(timeout);
          resolve({ success: false, stdout: '', stderr: err.message });
        }
      });

      try {
        conn.connect(sshConfig);
      } catch (err) {
        if (!isHandled) {
          isHandled = true;
          clearTimeout(timeout);
          resolve({ success: false, stdout: '', stderr: err.message });
        }
      }
    }
  });
}

/**
 * Execute SSH command and stream stdout/stderr chunks in real-time
 */
function executeSSHCommandStream(server, command, onData) {
  return new Promise((resolve) => {
    if (server.is_local === 1) {
      const child = exec(command, { maxBuffer: 10 * 1024 * 1024 });

      let stdout = '';
      let stderr = '';

      if (child.stdout) {
        child.stdout.on('data', data => {
          const str = data.toString();
          stdout += str;
          if (onData) onData(str);
        });
      }
      if (child.stderr) {
        child.stderr.on('data', data => {
          const str = data.toString();
          stderr += str;
          if (onData) onData(str);
        });
      }
      child.on('close', code => {
        resolve({ success: code === 0, code, stdout, stderr });
      });
      child.on('error', err => {
        if (onData) onData(`\n❌ Error: ${err.message}\n`);
        resolve({ success: false, stdout, stderr: err.message });
      });
    } else {
      const conn = new Client();
      let isHandled = false;

      // Slow PODs can need far longer than 10 minutes to download, so only give up
      // when the script has been silent for IDLE_TIMEOUT_MS (it prints progress
      // regularly), with a hard cap as a safety net.
      const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
      const MAX_DURATION_MS = 4 * 60 * 60 * 1000;
      const abort = (msg) => {
        if (!isHandled) {
          isHandled = true;
          clearTimeout(timeout);
          clearTimeout(hardTimeout);
          conn.end();
          if (onData) onData(`\n❌ ${msg}\n`);
          resolve({ success: false, stdout: '', stderr: msg });
        }
      };
      let timeout = setTimeout(() => abort('Tidak ada output dari POD selama 15 menit (timeout)'), IDLE_TIMEOUT_MS);
      const hardTimeout = setTimeout(() => abort('Deployment melebihi batas 4 jam (timeout)'), MAX_DURATION_MS);
      const touch = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => abort('Tidak ada output dari POD selama 15 menit (timeout)'), IDLE_TIMEOUT_MS);
      };

      const sshConfig = {
        host: server.host,
        port: server.port || 22,
        username: server.username || 'pod',
        readyTimeout: 30000,
        // keep the session alive across quiet periods on unstable links
        keepaliveInterval: 15000,
        keepaliveCountMax: 8
      };

      if (server.auth_type === 'key' && server.private_key) {
        sshConfig.privateKey = decrypt(server.private_key);
      } else {
        sshConfig.password = decrypt(server.password);
      }

      conn.on('ready', () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            clearTimeout(timeout);
            clearTimeout(hardTimeout);
            conn.end();
            if (onData) onData(`\n❌ Error exec SSH: ${err.message}\n`);
            return resolve({ success: false, stdout: '', stderr: err.message });
          }

          let stdout = '';
          let stderr = '';

          stream.on('data', (data) => {
            touch();
            const str = data.toString();
            stdout += str;
            if (onData) onData(str);
          });
          stream.stderr.on('data', (data) => {
            touch();
            const str = data.toString();
            stderr += str;
            if (onData) onData(str);
          });

          stream.on('close', (code) => {
            clearTimeout(timeout);
            clearTimeout(hardTimeout);
            conn.end();
            if (!isHandled) {
              isHandled = true;
              resolve({
                success: code === 0,
                code,
                stdout,
                stderr
              });
            }
          });
        });
      });

      conn.on('error', (err) => {
        clearTimeout(timeout);
        clearTimeout(hardTimeout);
        if (!isHandled) {
          isHandled = true;
          if (onData) onData(`\n❌ SSH Connection Error: ${err.message}\n`);
          resolve({ success: false, stdout: '', stderr: `Error koneksi SSH: ${err.message}` });
        }
      });

      conn.connect(sshConfig);
    }
  });
}

module.exports = {
  executeSSHCommand,
  executeSSHCommandStream
};
