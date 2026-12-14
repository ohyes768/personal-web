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

COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal

RUN go build -trimpath -ldflags="-s -w" -o /out/clipboard-sync ./cmd/clipboard-sync

FROM scratch

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /out/clipboard-sync /clipboard-sync

ENV LISTEN_ADDR=:8080
USER 10001:10001
EXPOSE 8080

ENTRYPOINT ["/clipboard-sync"]
CMD ["serve"]
