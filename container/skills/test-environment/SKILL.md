---
name: test-environment
description: Spin up an ephemeral EC2 instance for heavy testing — browser automation, database queries, docker compose stacks. Use when the current machine lacks resources for the task.
allowed-tools: Bash(test-env:*)
---

# Test Environment — Ephemeral EC2 for Heavy Testing

Launches a temporary EC2 spot instance (~$0.03/hr) with Docker, Node.js, Chromium, and agent-browser pre-installed. Use it to run browser tests, docker compose stacks, database queries, or anything too heavy for the current machine.

**The remote instance auto-terminates after the TTL expires (default: 60 min).**

## Quick Start

```bash
TEST_ENV=/home/node/.claude/skills/test-environment/test-env

# Launch an environment and clone a repo
$TEST_ENV launch \
  --setup "git clone https://github.com/user/myapp /app && cd /app && docker compose up -d"

# Run browser automation on the remote (same agent-browser commands you already know)
$TEST_ENV run "agent-browser open http://localhost:3000"
$TEST_ENV run "agent-browser snapshot -i"
$TEST_ENV run "agent-browser fill @e1 'test@example.com'"
$TEST_ENV run "agent-browser click @e3"

# Query the database directly
$TEST_ENV run "docker exec myapp-db psql -U postgres -d myapp -c 'SELECT id, email FROM users'"

# Check docker logs
$TEST_ENV run "cd /app && docker compose logs --tail=50 web"

# Clean up when done
$TEST_ENV destroy
```

## Commands

### launch

```bash
$TEST_ENV launch [options]
```

| Option | Default | Description |
|--------|---------|-------------|
| `--type` | `t3.large` | EC2 instance type (8GB RAM, 2 vCPU) |
| `--ttl` | `60` | Minutes until auto-termination |
| `--region` | auto-detect | AWS region |
| `--setup` | none | Shell commands to run after Docker/Node are installed |
| `--name` | `default` | Name for this environment (supports multiple simultaneous) |
| `--on-demand` | off | Use on-demand instead of spot pricing |
| `--disk` | `30` | Root volume size in GB |

### run

```bash
$TEST_ENV run [--name <name>] "<command>"
```

Runs a command on the remote instance via SSH. Supports any command: `agent-browser`, `docker`, `psql`, `curl`, `node`, etc.

```bash
# Run agent-browser (Chromium runs on the REMOTE instance — no local RAM cost)
$TEST_ENV run "agent-browser open http://localhost:3000/signup"
$TEST_ENV run "agent-browser snapshot -i"

# Query postgres
$TEST_ENV run "docker exec db psql -U postgres -c 'SELECT * FROM users LIMIT 10'"

# Run a script
$TEST_ENV run "cd /app && npm test"

# Check resource usage
$TEST_ENV run "free -h && docker stats --no-stream"
```

### upload / download

```bash
$TEST_ENV upload <local-path> <remote-path>
$TEST_ENV download <remote-path> <local-path>
```

Transfer files between the container and the remote instance.

```bash
# Upload a docker-compose file
$TEST_ENV upload ./docker-compose.yml /app/docker-compose.yml

# Download test results
$TEST_ENV download /app/test-results.json ./results.json
```

### status

```bash
$TEST_ENV status [--name <name>]
```

Check if the environment is running, how much time remains, and resource usage.

### destroy

```bash
$TEST_ENV destroy [--name <name>]
```

Terminates the instance and cleans up all AWS resources (key pair, security group).

### destroy-all

```bash
$TEST_ENV destroy-all
```

Destroys all active test environments.

## Example Workflows

### Test a web application signup flow

```bash
$TEST_ENV launch \
  --type t3.large \
  --ttl 30 \
  --setup "
    git clone https://github.com/user/myapp /app
    cd /app
    docker compose up -d
    sleep 10  # wait for services to start
  "

# Test the signup flow
$TEST_ENV run "agent-browser open http://localhost:3000/signup"
$TEST_ENV run "agent-browser snapshot -i"
$TEST_ENV run "agent-browser fill @e1 'testuser@gmail.com'"
$TEST_ENV run "agent-browser fill @e2 'TestPass123'"
$TEST_ENV run "agent-browser click @e3"
$TEST_ENV run "agent-browser wait --load networkidle"
$TEST_ENV run "agent-browser snapshot -i"

# Verify in the database
$TEST_ENV run "docker exec myapp-db psql -U postgres -d myapp -c \"SELECT id, email, created_at FROM users ORDER BY created_at DESC LIMIT 5\""

$TEST_ENV destroy
```

### Run integration tests on a larger machine

```bash
$TEST_ENV launch \
  --type t3.xlarge \
  --ttl 45 \
  --setup "
    git clone https://github.com/user/myapp /app
    cd /app
    npm ci
    docker compose -f docker-compose.test.yml up -d
  "

$TEST_ENV run "cd /app && npm run test:integration 2>&1"
$TEST_ENV download /app/coverage/lcov.info ./coverage.info
$TEST_ENV destroy
```

### Debug a running application

```bash
$TEST_ENV launch --setup "
  git clone https://github.com/user/myapp /app
  cd /app && git checkout feature-branch
  docker compose up -d
"

# Check service health
$TEST_ENV run "docker compose -f /app/docker-compose.yml ps"
$TEST_ENV run "curl -sf http://localhost:3000/health | jq ."

# Browse the app
$TEST_ENV run "agent-browser open http://localhost:3000"
$TEST_ENV run "agent-browser snapshot -i"

# Check logs
$TEST_ENV run "docker compose -f /app/docker-compose.yml logs --tail=100 web"

# Query the database
$TEST_ENV run "docker exec myapp-db psql -U postgres -d myapp -c 'SELECT * FROM migrations ORDER BY id DESC LIMIT 10'"

$TEST_ENV destroy
```

## Setup Requirements

The host machine needs:
1. **AWS credentials** in `~/.aws/` (access key with EC2 permissions)
2. The AWS credentials are mounted read-only into the container automatically

Minimum IAM permissions needed:
```json
{
  "Effect": "Allow",
  "Action": [
    "ec2:RunInstances", "ec2:TerminateInstances", "ec2:DescribeInstances",
    "ec2:DescribeImages", "ec2:DescribeVpcs", "ec2:DescribeSubnets",
    "ec2:CreateKeyPair", "ec2:DeleteKeyPair", "ec2:ImportKeyPair",
    "ec2:CreateSecurityGroup", "ec2:DeleteSecurityGroup",
    "ec2:AuthorizeSecurityGroupIngress",
    "ec2:CreateTags"
  ],
  "Resource": "*"
}
```

## Notes

- The environment auto-terminates after TTL as a safety net (even if you forget to destroy)
- Spot instances are ~70% cheaper than on-demand; use `--on-demand` if spot is unavailable
- State persists in the group workspace, so environments survive container restarts
- Multiple environments can run simultaneously with `--name`
- All `agent-browser` commands work identically on the remote instance
- `docker` and `docker compose` are pre-installed; `psql` client is available
