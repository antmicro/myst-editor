
FROM rust:1-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake clang && rm -rf /var/lib/apt/lists/*
ENV CC=clang CXX=clang++
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
# e.g. --build-arg FEATURES=external-backend
ARG FEATURES=""
RUN cargo build --release --locked --features "$FEATURES" && strip target/release/server

FROM debian:bookworm-slim
COPY --from=build /src/target/release/server /usr/local/bin/server
ENV HOST=0.0.0.0 \
    PORT=4444 \
    YPERSISTENCE=/data/db \
    LOGDIR=/data/logs
VOLUME /data
EXPOSE 4444
CMD ["server"]
