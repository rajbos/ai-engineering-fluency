# Version pin for the Ollama image that names tools in check-toolnames.yml.
# Nothing builds this file: start_ollama.sh runs the image on the FROM line.
# It exists because Dependabot updates Dockerfiles but not `services:` images
# in workflows. lint-toolnames.yml runs the real model when this line changes.
FROM ollama/ollama:0.40.25@sha256:d77166071334b4e4f1047054cbf9492e444b2d34dcd4b4dea571ef3aeeed896d
