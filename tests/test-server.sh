#!/usr/bin/env bash
#
# This scripts sets up apache proxy which will serve the
# contents in the build directory (created by npm run build)

set -e

if [ -z "$CI" ]; then 
    echo "This is supposed to run only in CI";
    exit 1;
fi

# Install Apache2
apt-get update
apt-get install -y apache2

# Set up the Apache configuration to serve the /ci/dist directory at port 4173
tee /etc/apache2/sites-available/000-default.conf <<EOF
<VirtualHost *:4173>
    DocumentRoot /ci/dist

    <Directory /ci/dist>
        Options Indexes FollowSymLinks
        AllowOverride None
        Require all granted
    </Directory>
</VirtualHost>
EOF

tee /etc/apache2/ports.conf <<EOF
Listen 4173
EOF

# Restart Apache to apply the changes
service apache2 restart

echo "Apache proxy server is running and serving the ./dist directory on port 4173"

# The Rust signal server built by the server-build job
mkdir -p "$PWD/docs"
HOST=0.0.0.0 PORT=4455 YPERSISTENCE="$PWD/docs" ./server/target/release/server &
server_pid=$!

# Wait until the server accepts connections, and stop early if it exits
for _ in $(seq 30); do
    if (exec 3<>/dev/tcp/127.0.0.1/4455) 2>/dev/null; then
        echo "Signal server is running on port 4455"
        exit 0
    fi
    if ! kill -0 "$server_pid" 2>/dev/null; then
        echo "The signal server exited before accepting connections"
        exit 1
    fi
    sleep 1
done
echo "The signal server didn't accept connections within 30 seconds"
exit 1