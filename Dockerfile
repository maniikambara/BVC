# BVC server image (works on x86 and ARM, including Oracle's free ARM VMs).
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY server ./server
RUN cargo build --release --locked -p bvc-web

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* && useradd --system --no-create-home bvc
WORKDIR /app
COPY --from=build /src/target/release/bvc-web /usr/local/bin/bvc-web
COPY web ./web
USER bvc
ENV PORT=8080 WEB_DIR=web
CMD ["bvc-web"]
