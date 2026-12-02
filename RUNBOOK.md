# stock-info runbook

**It is down.** `docker ps -a --filter name=stock-info`, then `docker logs --tail 100 stock-info`. Restart: `docker compose up -d` in apis/stock-info.

**It is unhealthy.** Check the health check output with `docker inspect --format '{{json .State.Health}}' stock-info`; look for the same time in Loki and the trace in Tempo.

**Bad deploy.** The deployer keeps a rollback tag (`rollback-<timestamp>`); retag it to the compose image tag and `docker compose up -d`.

**Restore data.** See /mnt/nas-backups/restore-notes.md.
