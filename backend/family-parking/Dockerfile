FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PARKING_DATA_DIR=/data

WORKDIR /app
COPY pyproject.toml ./
COPY parking ./parking
RUN pip install --no-cache-dir . \
    && mkdir /data /output \
    && chown 10001:10001 /data /output

USER 10001:10001
EXPOSE 8113
CMD ["uvicorn", "parking.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8113", "--no-access-log"]
