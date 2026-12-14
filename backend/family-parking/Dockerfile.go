FROM golang:1.26.12-alpine AS builder

ARG GOPROXY=https://goproxy.cn,direct
ENV GOTOOLCHAIN=local \
    CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64 \
    GOPROXY=${GOPROXY}

WORKDIR /src/go

COPY go/go.mod go/go.sum ./
RUN go mod download

COPY go/cmd ./cmd
COPY go/internal ./internal

RUN go build -trimpath -ldflags="-s -w" -o /out/parking ./cmd/parking

RUN mkdir -p /rootfs/data /rootfs/output /rootfs/tmp \
    && chown -R 10001:10001 /rootfs/data /rootfs/output /rootfs/tmp \
    && chmod 0755 /rootfs/data /rootfs/output \
    && chmod 1777 /rootfs/tmp

FROM scratch

COPY --from=builder /rootfs /
COPY --from=builder /out/parking /parking

ENV PARKING_DATA_DIR=/data
USER 10001:10001
EXPOSE 8113

ENTRYPOINT ["/parking"]
CMD ["serve"]
