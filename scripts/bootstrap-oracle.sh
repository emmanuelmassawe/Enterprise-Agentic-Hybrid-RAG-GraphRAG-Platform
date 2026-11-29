#!/usr/bin/env bash
# One-shot bootstrap for a fresh Oracle Cloud VM (agent.md §3.1, §12.5).
# Idempotent: safe to re-run. Run as a sudo-capable user (ubuntu/opc).
set -euo pipefail

echo "== bootstrap-oracle: $(uname -m) =="

# 1. Docker Engine (official convenience script; pins via apt on re-run).
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
sudo usermod -aG docker "$USER" || true

# 2. Docker Compose plugin.
if ! docker compose version >/dev/null 2>&1; then
  sudo apt-get update -y && sudo apt-get install -y docker-compose-plugin
fi

# 3. Swap (Ampere A1 has 12 GB; Neo4j heap+pagecache needs headroom).
if [ ! -f /swapfile ]; then
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

# 4. Firewall: SSH (key-only) + loopback 443 for cloudflared. Nothing else
#    inbound — Neo4j stays Docker-internal (§4.4 rule 2).
if command -v ufw >/dev/null 2>&1; then
  sudo ufw default deny incoming
  sudo ufw default allow outgoing
  sudo ufw allow 22/tcp
  sudo ufw --force enable
fi

# 5. Unattended security updates.
sudo apt-get install -y unattended-upgrades || true

echo "== done. Next: cd infra/oracle && cp .env.example .env (chmod 600) =="
