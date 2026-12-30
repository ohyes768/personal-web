# 多阶段构建：纯 Go（modernc.org/sqlite，CGO_ENABLED=0，零 CGO）
# 支持 amd64 / arm64：--build-arg TARGETARCH=arm64
FROM golang:1.26.12-alpine AS builder

ARG GOPROXY=https://goproxy.cn,direct
ARG TARGETOS=linux
ARG TARGETARCH=amd64

ENV GOTOOLCHAIN=local \
    CGO_ENABLED=0 \
    GOOS=${TARGETOS} \
    GOARCH=${TARGETARCH} \
    GOPROXY=${GOPROXY}

RUN apk add --no-cache ca-certificates

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY cmd ./cmd
COPY internal ./internal

RUN go build -trimpath -ldflags="-s -w" -o /out/xinjia-inbox ./cmd/xinjia-inbox \
    && mkdir -p /out/data && chown 10001:10001 /out/data

FROM scratch

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /out/xinjia-inbox /xinjia-inbox
# 预建 /data 数据目录（属主 10001）；bind mount 时以宿主机目录属主为准
COPY --from=builder --chown=10001:10001 /out/data /data

ENV LISTEN_ADDR=:8081 \
    DB_PATH=/data/xinjia.db
USER 10001:10001
EXPOSE 8081

ENTRYPOINT ["/xinjia-inbox"]
CMD ["serve"]
