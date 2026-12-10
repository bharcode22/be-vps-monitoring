const { resolveMinioAppPath } = require('./minioService');

/**
 * Generate binary check snippet for MinIO client (avoids GNU Midnight Commander collision)
 */
function generateMinioClientResolutionSnippet() {
  return `
if [ -x "/usr/local/bin/mc" ] && /usr/local/bin/mc --version 2>&1 | grep -qi "minio"; then
  MC_CMD="/usr/local/bin/mc"
elif command -v mcli >/dev/null 2>&1; then
  MC_CMD="mcli"
elif command -v minio-client >/dev/null 2>&1; then
  MC_CMD="minio-client"
elif command -v mc >/dev/null 2>&1 && mc --version 2>&1 | grep -qi "minio"; then
  MC_CMD="mc"
else
  MC_CMD="mc"
fi
`;
}

/**
 * Shell variable that is set to 1 when the MinIO download of app #idx failed
 */
function getDownloadFailVar(idx) {
  return `DL_FAIL_${idx}`;
}

/**
 * Generate download script snippet for batch parallel downloads
 */
function generateBatchDownloadScript(serverName, appConfigs, environment) {
  let downloadScript = `echo "[JENKINS_STAGE:1:START:${serverName}]"\necho "=== [STAGE 1/5] Clean & MinIO Parallel Download ==="\n`;
  downloadScript += generateMinioClientResolutionSnippet();

  downloadScript += `echo "  [INFO] Menghitung estimasi total ukuran artefak..."\n`;
  downloadScript += `TOTAL_BYTES=0\n`;
  downloadScript += `TARGET_DIRS=""\n`;
  downloadScript += `DOWNLOAD_PIDS=""\n`;

  appConfigs.forEach((cfg, idx) => {
    const minioAppPath = resolveMinioAppPath(cfg.app_name);
    const isDebApp = cfg.app_name === 'big-screen' || cfg.app_name === 'small-screen';
    
    // Add size calculation snippet
    if (isDebApp) {
      downloadScript += `APP_SIZE=$($MC_CMD ls --json minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version}/artifact-bundle-${cfg.version}.zip 2>/dev/null | grep -o '"size":[0-9]*' | cut -d: -f2 | head -n 1)\n`;
    } else {
      downloadScript += `APP_SIZE=$($MC_CMD ls --recursive --json minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version} 2>/dev/null | grep -o '"size":[0-9]*' | cut -d: -f2 | awk '{s+=$1} END {print s}')\n`;
    }
    downloadScript += `if [ -n "$APP_SIZE" ]; then TOTAL_BYTES=$(( TOTAL_BYTES + APP_SIZE )); fi\n`;

    const appDeployDir = isDebApp
      ? `/home/pod/workspace/Deployment/${cfg.app_name}-app`
      : `$HOME/${environment}`;

    downloadScript += `echo "  [$MC_CMD cp] Preparing directory ${appDeployDir}..."\n`;
    downloadScript += `mkdir -p "${appDeployDir}"\ncd "${appDeployDir}"\n`;
    downloadScript += `rm -rf dev-* feature-* 2>/dev/null || true\nrm -rf "${cfg.version}" 2>/dev/null || true\n`;
    downloadScript += `echo "  [$MC_CMD cp] Downloading ${cfg.app_name} (${cfg.version}) in background..."\n`;
    downloadScript += `TARGET_DIRS="$TARGET_DIRS \\"${appDeployDir}/${cfg.version}\\""\n`;

    if (isDebApp) {
      downloadScript += `mkdir -p "${cfg.version}"\ncd "${appDeployDir}/${cfg.version}"\n`;
      downloadScript += `$MC_CMD cp --disable-multipart minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version}/artifact-bundle-${cfg.version}.zip ./ &\n`;
      downloadScript += `DL_PID_${idx}=$!\n`;
    } else {
      downloadScript += `$MC_CMD cp --recursive minio-deploy/deploybox/${minioAppPath}/${environment}/${cfg.version} ./ &\n`;
      downloadScript += `DL_PID_${idx}=$!\n`;
    }
  });

  // Background monitor to print MB downloaded as a progress indicator in the logs
  downloadScript += `
TOT_MB=$(( TOTAL_BYTES / 1024 / 1024 ))
if [ "$TOT_MB" -eq 0 ]; then TOT_MB=1; fi
echo "  [INFO] Menjalankan pemantau progress download (~ \${TOT_MB} MB)..."
(
  while true; do
    # Calculate total size of ONLY the newly downloading app deployment directories
    CURRENT_SIZE=$(eval du -sb $TARGET_DIRS 2>/dev/null | awk '{s+=$1} END {print s}')
    if [ -n "$CURRENT_SIZE" ] && [ "$CURRENT_SIZE" -gt 0 ]; then
      CUR_MB=$(( CURRENT_SIZE / 1024 / 1024 ))
      PCT=$(( CUR_MB * 100 / TOT_MB ))
      if [ $PCT -gt 100 ]; then PCT=100; fi
      echo "  [PROGRESS] Total Terunduh: \${CUR_MB} MB / \${TOT_MB} MB (\${PCT}%)"
    fi
    sleep 3
  done
) &
MONITOR_PID=$!
`;

  // Wait for each download separately: a bare `wait $PIDS` only reports the
  // exit code of the last PID, which hid failed downloads before.
  downloadScript += `echo "  [$MC_CMD cp] Menunggu seluruh download paralel selesai..."\nDL_FAILED_APPS=""\n`;
  appConfigs.forEach((cfg, idx) => {
    const failVar = getDownloadFailVar(idx);
    downloadScript += `${failVar}=0\nif ! wait $DL_PID_${idx}; then ${failVar}=1; DL_FAILED_APPS="$DL_FAILED_APPS ${cfg.app_name}"; echo "  ❌ [$MC_CMD cp] Download ${cfg.app_name} (${cfg.version}) GAGAL"; fi\n`;
  });
  downloadScript += `kill $MONITOR_PID 2>/dev/null || true
if [ -z "$DL_FAILED_APPS" ]; then
  echo "✔ [STAGE 1/5 SELESAI] All MinIO artifacts downloaded successfully!"
  echo "[JENKINS_STAGE:1:END:${serverName}]"
else
  echo "❌ [STAGE 1/5] Download gagal untuk:$DL_FAILED_APPS (aplikasi tersebut tidak akan dideploy)"
  echo "[JENKINS_STAGE:1:FAIL:${serverName}]"
fi

`;
  return downloadScript;
}

/**
 * Generate Debian Package deployment snippet (.deb for small-screen & big-screen)
 */
function generateDebDeploymentSnippet(serverName, cfg, installLog) {
  return `
echo "[STAGE 2/5] Meng-unzip arsip artefak bundle (${cfg.app_name})..." | tee -a "$INSTALL_LOG"
ZIP_FILE=$(ls artifact-bundle-*.zip 2>/dev/null | head -n 1)
if [ -z "$ZIP_FILE" ]; then
  ZIP_FILE=$(find . -maxdepth 2 -name "artifact-bundle-*.zip" -o -name "*.zip" 2>/dev/null | head -n 1)
fi
if [ -n "$ZIP_FILE" ]; then
  unzip -o "$ZIP_FILE" 2>&1 | tee -a "$INSTALL_LOG"
fi
DEB_FILE=$(ls *.deb 2>/dev/null | head -n 1)
if [ -z "$DEB_FILE" ]; then
  DEB_FILE=$(find . -maxdepth 2 -name "*.deb" 2>/dev/null | head -n 1)
fi
PKG_NAME="${cfg.app_name}"

if [ -n "$DEB_FILE" ]; then
  DETECTED_PKG=$(dpkg -I "$DEB_FILE" 2>/dev/null | grep "Package:" | cut -d: -f2 | tr -d '[:space:]')
  if [ -n "$DETECTED_PKG" ]; then PKG_NAME="$DETECTED_PKG"; fi
  echo "Paket Debian terverifikasi: $DEB_FILE (Nama paket: $PKG_NAME)" | tee -a "$INSTALL_LOG"
  dpkg -I "$DEB_FILE" 2>&1 | tee -a "$INSTALL_LOG" || true
fi

if [ -z "$DEB_FILE" ]; then
  # Stop here: removing the installed package without a replacement would leave the screen app missing
  echo "❌ Paket Debian (.deb) tidak ditemukan! Versi lama TIDAK dihapus." | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:2:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
else
NEW_DEB_VER=$(dpkg-deb -f "$DEB_FILE" Version 2>/dev/null || echo "")
echo "[JENKINS_STAGE:2:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:3:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 3/5] Menghapus versi lama paket \$PKG_NAME dari sistem host OS..." | tee -a "$INSTALL_LOG"

# 1. Hentikan proses aplikasi yang sedang berjalan secara aman (tanpa menghentikan shell SSH deployment)
echo "Menghentikan proses $PKG_NAME yang sedang aktif di Host OS..." | tee -a "$INSTALL_LOG"
sudo systemctl stop "$PKG_NAME" 2>/dev/null || true
sudo systemctl stop "${cfg.app_name}" 2>/dev/null || true

# Gunakan kill exact binary name / /usr/bin/$PKG_NAME
EXACT_PIDS=$(pgrep -x "$PKG_NAME" 2>/dev/null || pgrep -x "${cfg.app_name}" 2>/dev/null || pgrep -f "^/usr/bin/$PKG_NAME" 2>/dev/null || true)
if [ -n "$EXACT_PIDS" ]; then
  echo "Menghentikan PID aktif: $EXACT_PIDS..." | tee -a "$INSTALL_LOG"
  sudo kill -9 $EXACT_PIDS 2>/dev/null || true
fi

# 2. Periksa & hapus paket terpasang sebelumnya via dpkg
TARGET_PKGS=("\$PKG_NAME" "${cfg.app_name}" "${cfg.app_name}-app")
for P in "\${TARGET_PKGS[@]}"; do
  if dpkg -l | grep -q "^ii.*$P"; then
    CURR_VER=$(dpkg-query -W -f='\${Version}' $P 2>/dev/null || echo "unknown")
    echo "📦 Versi terpasang ditemukan: $P (versi $CURR_VER). Menghapus paket..." | tee -a "$INSTALL_LOG"
    sudo dpkg -r $P 2>&1 | tee -a "$INSTALL_LOG" || sudo dpkg --purge $P 2>&1 | tee -a "$INSTALL_LOG" || true
    if dpkg -l | grep -q "^ii.*$P"; then
      echo "⚠️ Mencoba force purge untuk $P..." | tee -a "$INSTALL_LOG"
      sudo dpkg --purge --force-all $P 2>&1 | tee -a "$INSTALL_LOG" || true
    fi
  fi
done

# 3. Bersihkan file sisa di direktori sistem /usr
echo "Membersihkan file sisa di direktori sistem..." | tee -a "$INSTALL_LOG"
sudo find /usr -name "*${cfg.app_name}*" -type f 2>/dev/null | head -10 2>&1 | tee -a "$INSTALL_LOG" || true
echo "✔ Pembersihan versi lama selesai." | tee -a "$INSTALL_LOG"
echo "[JENKINS_STAGE:3:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:4:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 4/5] Meng-install paket Debian baru (\$PKG_NAME)..." | tee -a "$INSTALL_LOG"
sudo dpkg -i "$DEB_FILE" 2>&1 | tee -a "$INSTALL_LOG" || (sudo apt-get update && sudo apt-get install -f -y 2>&1 | tee -a "$INSTALL_LOG")
echo "[JENKINS_STAGE:4:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:5:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 5/5] Memverifikasi status instalasi Host OS (\$PKG_NAME)..." | tee -a "$INSTALL_LOG"
dpkg -l | grep "^ii.*\$PKG_NAME" 2>&1 | tee -a "$INSTALL_LOG" || true
INSTALLED_VER=$(dpkg-query -W -f='\${Version}' \$PKG_NAME 2>/dev/null || echo "NOT_FOUND")

# Success only when the installed version is the one inside the new .deb
if [ "$INSTALLED_VER" != "NOT_FOUND" ] && { [ -z "$NEW_DEB_VER" ] || [ "$INSTALLED_VER" = "$NEW_DEB_VER" ]; }; then
  echo "✔ [SUCCESS] Aplikasi Host OS \$PKG_NAME (versi \${INSTALLED_VER}) berhasil terpasang di server ${serverName}!" | tee -a "$INSTALL_LOG"
  dpkg --verify \$PKG_NAME 2>&1 | tee -a "$INSTALL_LOG" || true
  echo "[JENKINS_STAGE:5:END:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_SUCCESS:${cfg.app_name}:${serverName}"
else
  echo "❌ [ERROR] Aplikasi Host OS \$PKG_NAME gagal terpasang di ${serverName}! (terpasang: \${INSTALLED_VER}, diharapkan: \${NEW_DEB_VER:-?})" | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:5:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
fi
fi
echo "Log lengkap tersimpan di server: $INSTALL_LOG"
`;
}

/**
 * Generate Docker deployment snippet for backend microservices
 */
function generateDockerDeploymentSnippet(serverName, cfg, envFileSnippet, prismaSnippet, installLog) {
  return `
echo "[STAGE 2/5] Meng-unzip arsip artefak (${cfg.app_name})..."
ZIP_FILE=$(ls artifact-bundle-*.zip 2>/dev/null | head -n 1)
if [ -z "$ZIP_FILE" ]; then
  ZIP_FILE=$(find . -maxdepth 2 -name "artifact-bundle-*.zip" -o -name "*.zip" 2>/dev/null | head -n 1)
fi
if [ -n "$ZIP_FILE" ]; then
  echo "Meng-unzip artefak bundle: $ZIP_FILE..." | tee -a "$INSTALL_LOG"
  unzip -o "$ZIP_FILE" 2>&1 | tee -a "$INSTALL_LOG"
fi
echo "[JENKINS_STAGE:2:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:3:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 3/5] Meng-inject file .env & Prisma Migration (${cfg.app_name})..."
${envFileSnippet}
${prismaSnippet}
echo "[JENKINS_STAGE:3:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:4:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 4/5] Memuat Docker Image tarball & Pre-creating Host Volume Directories (${cfg.app_name})..."

mkdir -p /home/pod/Documents/tokens /home/pod/videos /home/pod/images /home/pod/sounds /home/pod/logs /home/pod/flow-editor ./routes/others ./logs 2>/dev/null || true
chmod -R 777 /home/pod/Documents/tokens /home/pod/videos /home/pod/images /home/pod/sounds /home/pod/logs /home/pod/flow-editor . 2>/dev/null || true
sudo chmod -R 777 . 2>/dev/null || true

COMPOSE_FILE=$(ls docker-compose.yaml docker-compose.yml docker-compose.prod.yaml docker-compose.prod.yml compose.yaml compose.yml 2>/dev/null | head -n 1)
if [ -z "$COMPOSE_FILE" ]; then
  COMPOSE_FILE=$(find . -maxdepth 2 -name "docker-compose*.y*ml" -o -name "compose*.y*ml" 2>/dev/null | head -n 1)
fi

if [ -z "$COMPOSE_FILE" ]; then
  # Without a compose file the new version cannot be started, so keep the running container untouched
  echo "❌ File docker-compose tidak ditemukan di $(pwd). Kontainer lama TIDAK dihentikan." | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:4:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
else
  echo "Menghentikan service via compose: $COMPOSE_FILE..." | tee -a "$INSTALL_LOG"
  docker compose -f "$COMPOSE_FILE" down 2>&1 | tee -a "$INSTALL_LOG" || docker-compose -f "$COMPOSE_FILE" down 2>&1 | tee -a "$INSTALL_LOG" || true
docker stop ${cfg.app_name} 2>/dev/null || true
docker rm -f ${cfg.app_name} ${cfg.app_name}-1 dev-${cfg.app_name} dev-${cfg.app_name}-1 2>/dev/null || true
docker image prune -f 2>/dev/null || true

IMAGE_FILE=$(ls image-*.tar.gz 2>/dev/null | head -n 1)
if [ -z "$IMAGE_FILE" ]; then
  IMAGE_FILE=$(find . -maxdepth 2 -name "image-*.tar.gz" -o -name "*.tar.gz" 2>/dev/null | head -n 1)
fi

if [ -n "$IMAGE_FILE" ]; then
  echo "  [docker load] Loading Docker Image from $IMAGE_FILE..." | tee -a "$INSTALL_LOG"
  docker load < "$IMAGE_FILE" 2>&1 | tee -a "$INSTALL_LOG"
fi
echo "[JENKINS_STAGE:4:END:${serverName}:${cfg.app_name}]"

echo "[JENKINS_STAGE:5:START:${serverName}:${cfg.app_name}]"
echo "[STAGE 5/5] Menjalankan Docker Compose Up (${cfg.app_name})..."
# Pre-create internal directory as root to prevent EACCES on non-root container users
mkdir -p ./routes/others ./logs 2>/dev/null || true
chmod -R 777 . 2>/dev/null || true
docker compose -f "$COMPOSE_FILE" run --rm -u 0 "${cfg.app_name}" sh -c "mkdir -p /app/routes/others /app/logs && chmod -R 777 /app 2>/dev/null || true" 2>/dev/null || docker-compose -f "$COMPOSE_FILE" run --rm -u 0 "${cfg.app_name}" sh -c "mkdir -p /app/routes/others /app/logs && chmod -R 777 /app 2>/dev/null || true" 2>/dev/null || true

echo "Menjalankan Docker Compose Up ($COMPOSE_FILE)..." | tee -a "$INSTALL_LOG"
docker compose -f "$COMPOSE_FILE" up -d --force-recreate --remove-orphans 2>&1 | tee -a "$INSTALL_LOG" || docker-compose -f "$COMPOSE_FILE" up -d --force-recreate --remove-orphans 2>&1 | tee -a "$INSTALL_LOG"

echo "Menunggu inisialisasi kontainer 5 detik..."
sleep 5

# Find the container of THIS service: compose service first, then exact container names
# (a plain "grep -i <app>" also matched other containers whose name merely contains it)
CID=$(docker compose -f "$COMPOSE_FILE" ps -a -q "${cfg.app_name}" 2>/dev/null | head -n 1)
if [ -z "$CID" ]; then
  CID=$(docker-compose -f "$COMPOSE_FILE" ps -q "${cfg.app_name}" 2>/dev/null | head -n 1)
fi
if [ -z "$CID" ]; then
  CID=$(docker ps -a --format '{{.ID}} {{.Names}}' | awk -v a="${cfg.app_name}" '$2==a || $2==a"-1" || $2=="dev-"a || $2=="dev-"a"-1" || $2 ~ ("[-_]" a "[-_]1$") {print $1; exit}')
fi
C_STATE="not-found"
C_RESTARTS=0
if [ -n "$CID" ]; then
  C_STATE=$(docker inspect -f '{{.State.Status}}' "$CID" 2>/dev/null || echo "unknown")
  C_RESTARTS=$(docker inspect -f '{{.RestartCount}}' "$CID" 2>/dev/null || echo 0)
fi

# Success = running and not crash-looping. An "Exited" container is a failure.
if [ "$C_STATE" = "running" ] && [ "\${C_RESTARTS:-0}" -eq 0 ]; then
  echo "✔ [SUCCESS] Kontainer ${cfg.app_name} berjalan (running) di server ${serverName}!" | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:5:END:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_SUCCESS:${cfg.app_name}:${serverName}"
else
  echo "❌ [ERROR] Kontainer ${cfg.app_name} tidak berjalan normal (status: $C_STATE, restart: $C_RESTARTS)" | tee -a "$INSTALL_LOG"
  echo "--- DIAGNOSTIK DOCKER COMPOSE PS (${cfg.app_name}) ---" | tee -a "$INSTALL_LOG"
  docker compose -f "$COMPOSE_FILE" ps -a 2>&1 | tee -a "$INSTALL_LOG" || true
  if [ -n "$CID" ]; then
    echo "--- DIAGNOSTIK DOCKER LOGS (${cfg.app_name}) ---" | tee -a "$INSTALL_LOG"
    docker logs --tail 30 "$CID" 2>&1 | tee -a "$INSTALL_LOG" || true
  fi
  echo "--------------------------------------------------" | tee -a "$INSTALL_LOG"
  echo "[JENKINS_STAGE:5:FAIL:${serverName}:${cfg.app_name}]"
  echo "STATUS_APP_FAIL:${cfg.app_name}:${serverName}"
fi
fi
echo "Log lengkap tersimpan di server: $INSTALL_LOG"
`;
}

module.exports = {
  getDownloadFailVar,
  generateMinioClientResolutionSnippet,
  generateBatchDownloadScript,
  generateDebDeploymentSnippet,
  generateDockerDeploymentSnippet
};
