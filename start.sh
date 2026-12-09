#!/bin/sh

echo "SERVER_PORT=$SERVER_PORT"

wget -q -O /tmp/baihu.tar.gz \
  "https://github.com/engigu/baihu-panel/releases/download/v1.7.0/baihu-linux-amd64.tar.gz"

tar -xzf /tmp/baihu.tar.gz
rm -f /tmp/baihu.tar.gz

chmod +x baihu-linux-amd64

export BH_SERVER_HOST=0.0.0.0
export BH_SERVER_PORT="${PORT:-3000}"

echo "Starting Baihu on port: $BH_SERVER_PORT"




# Start Baihu and save all startup logs
./baihu-linux-amd64 server > /tmp/baihu-out.log 2>&1 &
BAIHU_PID=$!

echo "Waiting for Baihu..."

# Wait for HTTP service
i=0
while true; do
    HTTP_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' \
      "http://127.0.0.1:${BH_SERVER_PORT}/" 2>/dev/null || true)

    if [ -n "$HTTP_STATUS" ] && [ "$HTTP_STATUS" != "000" ]; then
        break
    fi

    if ! kill -0 "$BAIHU_PID" 2>/dev/null; then
        echo "ERROR: Baihu process exited"
        exit 1
    fi

    i=$((i + 1))
    if [ "$i" -ge 60 ]; then
        echo "ERROR: Baihu startup timeout"
        exit 1
    fi

    sleep 1
done

sleep 2

# Extract initial admin password from startup logs
echo "Extracting initial admin password..."

DEFAULT_PASSWORD=$(tail -n 100 /tmp/baihu-out.log \
    | grep -oP '密\s*码:\s*\K[^,[:space:]]+' \
    | tail -n 1 || true)

if [ -z "$DEFAULT_PASSWORD" ]; then
    echo "ERROR: Initial password not found in startup logs"
else
    echo "Initial admin password found."

    # Login with initial password
    curl -sS -c /tmp/baihu-cookies.txt \
      -o /tmp/baihu-login-response.txt \
      "http://127.0.0.1:${BH_SERVER_PORT}/api/v1/auth/login" \
      -H 'content-type: application/json' \
      --data-raw "{\"username\":\"admin\",\"password\":\"$DEFAULT_PASSWORD\"}"

    # Verify login cookie
    if grep -q 'BHToken' /tmp/baihu-cookies.txt; then

        echo "Admin login successful."
        echo "Resetting admin password..."

        # Change admin password
        RESET_RESPONSE=$(
          curl -sS -b /tmp/baihu-cookies.txt \
            "http://127.0.0.1:${BH_SERVER_PORT}/api/v1/settings/password" \
            -H 'content-type: application/json' \
            --data-raw "{\"old_password\":\"$DEFAULT_PASSWORD\",\"new_password\":\"$BAIHU_ADMIN_PASSWORD\"}" \
            -w '\n%{http_code}'
        )

        HTTP_CODE=$(printf '%s\n' "$RESET_RESPONSE" | tail -n 1)
        RESPONSE_BODY=$(printf '%s\n' "$RESET_RESPONSE" | sed '$d')

        if [ "$HTTP_CODE" = "200" ]; then
            echo "SUCCESS: Admin password reset completed."
        else
            echo "ERROR: Password reset failed."
            echo "HTTP status: $HTTP_CODE"
            echo "$RESPONSE_BODY"
        fi

    else
        echo "ERROR: Admin login failed."
    fi
fi

# Keep Baihu running
wait "$BAIHU_PID"
