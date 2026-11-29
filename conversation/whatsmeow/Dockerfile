# The worker as an app-side container hatch. Its channel port is the runtime's
# loopback origin, so it runs on the host network beside the runtime.
FROM golang:1.27.1-alpine@sha256:8a5910f31396cd4d89662f56c68b3ae31d374308270a1c3bd96672ee5ed43414 AS build
WORKDIR /src
ENV GOTOOLCHAIN=local CGO_ENABLED=0
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN go vet ./... && go build -trimpath -o /out/truco-whatsmeow .

FROM alpine/curl:latest@sha256:6ec8ce33ad0bc09bcd6ef84da63f0fe139bb843d5db50b7adc2700fad5accbf2
COPY --from=build /out/truco-whatsmeow /usr/local/bin/truco-whatsmeow
USER 65532:65532
WORKDIR /var/lib/truco-whatsmeow
ENTRYPOINT ["/usr/local/bin/truco-whatsmeow", "--session=/var/lib/truco-whatsmeow/.session"]
