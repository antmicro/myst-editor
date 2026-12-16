
FROM rust:1-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake clang && rm -rf /var/lib/apt/lists/*
ENV CC=clang CXX=clang++
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
# e.g. --build-arg FEATURES=external-backend,metrics
ARG FEATURES=""
RUN cargo build --release --locked --features "$FEATURES" && strip target/release/server

FROM debian:bookworm-slim
# root certificates, for sending metrics to an https:// collector
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/server /usr/local/bin/server
ENV HOST=0.0.0.0 \
    PORT=4444 \
    YPERSISTENCE=/data/db \
    LOGDIR=/data/logs
# shown as service.version in metrics, e.g. --build-arg GIT_SHA=$(git rev-parse --short HEAD).
# set here in the last stage, so a new value doesn't rebuild the server
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
VOLUME /data
EXPOSE 4444
CMD ["server"]
