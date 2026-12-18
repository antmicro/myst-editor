#!/bin/sh

exec podman run --rm --init --network host --user root --name "myst-server-$PORT" \
  -e HOST -e PORT -e YPERSISTENCE -e LOGDIR \
  -v "$YPERSISTENCE:$YPERSISTENCE" \
  "$IMAGE"
