FROM python:3.13-alpine
WORKDIR /app
COPY server.py ./
COPY static ./static
COPY firefox ./firefox
USER 65534:65534
EXPOSE 8080
CMD ["python3", "-u", "server.py", "--host", "0.0.0.0", "--port", "8080"]
