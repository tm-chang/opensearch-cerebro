FROM node:22-bookworm-slim AS frontend
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/index.html frontend/vite.config.js ./
COPY frontend/src ./src
RUN npm run build

FROM python:3.14-slim-bookworm AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    CLUSTERS_FILE=/data/clusters.json \
    INDEX_QUOTAS_FILE=/data/index-quotas.json
WORKDIR /app
COPY backend/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt \
    && groupadd --gid 10001 cerebro \
    && useradd --uid 10001 --gid 10001 --no-create-home cerebro \
    && mkdir /data \
    && chown 10001:10001 /data
COPY backend/app ./app
COPY LICENSE LICENSE.cerebro ./licenses/
COPY --from=frontend /build/node_modules/react/LICENSE ./licenses/react-LICENSE
COPY --from=frontend /build/node_modules/react-dom/LICENSE ./licenses/react-dom-LICENSE
COPY --from=frontend /build/node_modules/scheduler/LICENSE ./licenses/scheduler-LICENSE
COPY --from=frontend /build/dist ./static
USER 10001:10001
EXPOSE 8000
CMD ["uvicorn", "app.container_app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
